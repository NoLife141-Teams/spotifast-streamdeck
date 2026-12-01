import { access, readFile, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

const replyPrefix = 'spotifast:now ';
const replyLimit = 16 * 1024;
const replyTimeout = 250;

export async function readLocalSnapshot(executable) {
  const { LOCALAPPDATA, ProgramFiles } = process.env;
  if (process.platform !== 'win32' || !LOCALAPPDATA || !path.isAbsolute(executable)) return;

  // Portable copies have separate instance slots. Use the installed slot only
  // when the executable resolved to a standard Windows installation path.
  const installed = [path.join(LOCALAPPDATA, 'Programs', 'Spotifast', 'spotifast.exe')];
  if (ProgramFiles) installed.push(path.join(ProgramFiles, 'Spotifast', 'spotifast.exe'));
  const selected = path.resolve(executable).toLowerCase();
  if (!installed.some(candidate => path.resolve(candidate).toLowerCase() === selected)) return;
  const [directory, resolvedExecutable] = await Promise.all([
    realpath(path.dirname(executable)), realpath(executable)
  ]);
  // An alias in the parent path (such as a junction or a Windows short path)
  // is fine. The executable itself must still resolve inside that directory.
  if (resolvedExecutable.toLowerCase() !== path.join(directory, 'spotifast.exe').toLowerCase()) return;
  const portableMarker = path.join(directory, 'spotifast-portable.txt');
  const portable = await access(portableMarker).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (portable) return;

  // Read the descriptor each time so a restarted player can publish a new
  // port and token. The token is sent only over the local control connection.
  const key = await readFile(path.join(LOCALAPPDATA, 'paolino', 'spotifast', 'data', 'instance', 'instance.key'), 'utf8');
  const descriptor = /^(\d{1,5})\r?\n([0-9a-f]{64})\r?\n$/i.exec(key);
  if (!descriptor) return;
  const port = Number(descriptor[1]);
  if (port < 1 || port > 65535) return;

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => socket.destroy(new Error('Spotifast status reply timed out')), replyTimeout);
    const chunks = [];
    let bytes = 0;
    socket.once('connect', () => socket.write(`${descriptor[2]}\nspotifast:nowplaying\n`));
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
