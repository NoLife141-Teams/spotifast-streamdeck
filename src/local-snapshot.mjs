import { access, readFile, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

const playbackQuery = { verb: 'nowplaying', replyPrefix: 'spotifast:now ', replyLimit: 16 * 1024 };
const deviceQuery = { verb: 'devices', replyPrefix: 'spotifast:devices ', replyLimit: 1024 * 1024 };
const replyTimeout = 250;
const eligibilityLifetimeMs = 5_000;

export async function installedDataDirectory(executable, files = { access, realpath }) {
  const { LOCALAPPDATA, ProgramFiles } = process.env;
  if (process.platform !== 'win32' || !LOCALAPPDATA || !path.isAbsolute(executable)) return;
  const selected = path.resolve(executable).toLowerCase();
  if (await isInstalled(executable, selected, LOCALAPPDATA, ProgramFiles, files)) {
    return path.join(LOCALAPPDATA, 'paolino', 'spotifast', 'data');
  }
}

export function createLocalSnapshotReader({ now = () => performance.now(), files = { access, readFile, realpath } } = {}) {
  let eligibility;
  async function readSnapshot(executable, query, recheckInstallation, signal, valid) {
    const { LOCALAPPDATA, ProgramFiles } = process.env;
    if (process.platform !== 'win32' || !LOCALAPPDATA || !path.isAbsolute(executable)) {
      eligibility = undefined;
      return;
    }

    const selected = path.resolve(executable).toLowerCase();
    const checkedAt = now();
    // Keep installation changes observable without resolving paths on every poll.
    if (recheckInstallation || eligibility?.selected !== selected || eligibility.localAppData !== LOCALAPPDATA ||
        eligibility.programFiles !== ProgramFiles || checkedAt >= eligibility.expiresAt) {
      eligibility = undefined;
      const directory = await installedDataDirectory(executable, files);
      signal?.throwIfAborted();
      eligibility = { selected, localAppData: LOCALAPPDATA, programFiles: ProgramFiles, directory, expiresAt: checkedAt + eligibilityLifetimeMs };
    }
    if (eligibility.directory && (!valid || valid())) return readInstanceSnapshot(eligibility.directory, files.readFile, query, signal, valid);
  }
  return function readLocalSnapshot(executable, { recheckInstallation = false, inventory = false, valid } = {}) {
    const query = inventory ? deviceQuery : playbackQuery;
    if (!recheckInstallation && !inventory) return readSnapshot(executable, query, false, undefined, valid);

    // Device commands and seek verify the selected installation on every read.
    // Their deadline covers filesystem I/O as well as the socket reply.
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(inventory ? 'Spotifast local device query timed out' : 'Spotifast local seek status timed out');
        controller.abort(error);
        reject(error);
      }, replyTimeout);
    });
    return Promise.race([readSnapshot(executable, query, true, controller.signal, valid), deadline]).finally(() => clearTimeout(timer));
  };
}

async function isInstalled(executable, selected, localAppData, programFiles, files) {
  // Portable copies have separate instance slots. Use the installed slot only
  // when the executable resolved to a standard Windows installation path.
  const installed = [path.join(localAppData, 'Programs', 'Spotifast', 'spotifast.exe')];
  if (programFiles) installed.push(path.join(programFiles, 'Spotifast', 'spotifast.exe'));
  if (!installed.some(candidate => path.resolve(candidate).toLowerCase() === selected)) return false;
  const [directory, resolvedExecutable] = await Promise.all([
    files.realpath(path.dirname(executable)), files.realpath(executable)
  ]);
  // An alias in the parent path (such as a junction or a Windows short path)
  // is fine. The executable itself must still resolve inside that directory.
  if (resolvedExecutable.toLowerCase() !== path.join(directory, 'spotifast.exe').toLowerCase()) return false;
  const portableMarker = path.join(directory, 'spotifast-portable.txt');
  return files.access(portableMarker).then(() => false, error => {
    if (error.code !== 'ENOENT') throw error;
    return true;
  });
}

async function readInstanceSnapshot(directory, readDescriptor, { verb, replyPrefix, replyLimit }, signal, valid) {
  // Read the descriptor each time so a restarted player can publish a new
  // port and token. The token is sent only over the local control connection.
  const key = await readDescriptor(path.join(directory, 'instance', 'instance.key'), { encoding: 'utf8', signal });
  signal?.throwIfAborted();
  if (valid && !valid()) return;
  const descriptor = /^(\d{1,5})\r?\n([0-9a-f]{64})\r?\n$/i.exec(key);
  if (!descriptor) return;
  const port = Number(descriptor[1]);
  if (port < 1 || port > 65535) return;

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port, signal });
    const timer = signal ? undefined : setTimeout(() => socket.destroy(new Error('Spotifast status reply timed out')), replyTimeout);
    const chunks = [];
    let bytes = 0;
    socket.once('connect', () => {
      try {
        if (valid && !valid()) socket.destroy();
        else socket.write(`${descriptor[2]}\nspotifast:${verb}\n`);
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > replyLimit) socket.destroy(new Error('Spotifast status reply exceeded its size limit'));
      else chunks.push(chunk);
    });
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    socket.once('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8');
      const valid = reply.startsWith(replyPrefix) && /^[^\r\n]+\r?\n$/.test(reply);
      resolve(valid ? reply.slice(replyPrefix.length) : undefined);
    });
  });
}
