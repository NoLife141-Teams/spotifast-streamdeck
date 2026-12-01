import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Spotifast, parseNowPlaying } from '../src/core.mjs';
import { createLocalSnapshotReader } from '../src/local-snapshot.mjs';

const token = 'a'.repeat(64);
const snapshot = (state, title, { position = '1500', device = 'Speaker' } = {}) =>
  [state, title, 'Artist', 'Album', position, '120000', '45', 'off', 'off', '', 'no', device].join('\t');

async function fixture(t, { useJunction = false, cliStatus = snapshot('paused', 'CLI fallback'), cliDevices = [], sleep } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'spotifast-local-snapshot-'));
  const previous = process.env.LOCALAPPDATA;
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(root, { recursive: true, force: true });
  });

  let localAppData = root;
  if (useJunction) {
    const target = path.join(root, 'target');
    await mkdir(target);
    localAppData = path.join(root, 'alias');
    await symlink(target, localAppData, 'junction');
  }
  process.env.LOCALAPPDATA = localAppData;
  const executable = path.join(localAppData, 'Programs', 'Spotifast', 'spotifast.exe');
  const descriptor = path.join(localAppData, 'paolino', 'spotifast', 'data', 'instance', 'instance.key');
  for (const file of [executable, descriptor]) await mkdir(path.dirname(file), { recursive: true });
  await writeFile(executable, '');
  const calls = [];
  const client = new Spotifast({ sleep, executeFile: async (exe, args) => {
    calls.push({ exe, args });
    if (args[0] === 'now-playing') return { stdout: cliStatus };
    if (args[0] === 'devices') return { stdout: JSON.stringify(cliDevices) };
    return { stdout: '' };
  } });
  return { client, calls, executable, descriptor };
}

async function listen(t, descriptor, answer, secret = token) {
  const requests = [];
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    let request = '';
    socket.on('data', chunk => {
      request += chunk;
      if (request.split('\n').length < 3) return;
      requests.push(request);
      answer(socket);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await writeFile(descriptor, `${server.address().port}\n${secret}\n`);
  return requests;
}

const windowsOnly = { skip: process.platform !== 'win32' };

test('healthy polls reuse installation checks while descriptor reads remain current', windowsOnly, async t => {
  const { executable, descriptor } = await fixture(t);
  const reply = snapshot('playing', 'Local track');
  const requests = await listen(t, descriptor, socket => socket.end(`spotifast:now ${reply}\n`));
  const counts = { realpath: 0, access: 0, readFile: 0 };
  let now = 0;
  const readSnapshot = createLocalSnapshotReader({ now: () => now, files: {
    realpath: (...args) => { counts.realpath++; return realpath(...args); },
    access: (...args) => { counts.access++; return access(...args); },
    readFile: (...args) => { counts.readFile++; return readFile(...args); }
  } });
  for (const elapsed of [0, 1500, 3000, 4500]) {
    now = elapsed;
    assert.equal(await readSnapshot(executable), reply + '\n');
  }
  assert.deepEqual(counts, { realpath: 2, access: 1, readFile: 4 });

  const marker = path.join(path.dirname(executable), 'spotifast-portable.txt');
  await writeFile(marker, 'spotifast-portable-v1');
  now = 5000;
  assert.equal(await readSnapshot(executable), undefined);
  now = 6500;
  assert.equal(await readSnapshot(executable), undefined);
  assert.deepEqual(counts, { realpath: 4, access: 2, readFile: 4 });

  await unlink(marker);
  now = 10000;
  assert.equal(await readSnapshot(executable), reply + '\n');
  assert.deepEqual(counts, { realpath: 6, access: 3, readFile: 5 });
  assert.equal(requests.length, 5);
});

test('local polling and restart work without the CLI when the profile path is a Windows junction', windowsOnly, async t => {
  const { client, calls, descriptor } = await fixture(t, { useJunction: true });
  let raw = snapshot('playing', 'First track');
  const first = await listen(t, descriptor, socket => {
    socket.write('spotifast:');
    socket.end(`now ${raw}\n`);
  });
  const [a, b] = await Promise.all([client.snapshot(), client.snapshot()]);
  assert.equal(a.title, 'First track');
  assert.deepEqual(a, b);
  assert.deepEqual(first, [`${token}\nspotifast:nowplaying\n`]);

  raw = snapshot('paused', 'Second track');
  const rotatedToken = 'b'.repeat(64);
  const restarted = await listen(t, descriptor, socket => socket.end(`spotifast:now ${raw}\n`), rotatedToken);
  const changed = await client.snapshot();
  assert.equal(changed.title, 'Second track');
  assert.equal(changed.state, 'paused');
  assert.equal(changed.device, 'Speaker');
  assert.deepEqual(restarted, [`${rotatedToken}\nspotifast:nowplaying\n`]);
  assert.deepEqual(calls, []);
});

const speaker = { id: 'speaker-1', name: 'Kitchen', kind: 'Speaker', active: false };
const inventoryReply = list => 'spotifast:devices ' + JSON.stringify(list) + '\n';
const deviceRequest = secret => secret + '\nspotifast:devices\n';

test('local device discovery returns the second list after the wait, including an empty list after restart', windowsOnly, async t => {
  let restarted, descriptor;
  const rotatedToken = 'b'.repeat(64);
  const sleep = async ms => {
    assert.equal(ms, 500);
    restarted = await listen(t, descriptor, socket => socket.end(inventoryReply([])), rotatedToken);
  };
  const player = await fixture(t, { sleep });
  ({ descriptor } = player);
  const initial = await listen(t, descriptor, socket => {
    socket.write('spotifast:');
    socket.end('devices ' + JSON.stringify([speaker]) + '\r\n');
  });
  assert.deepEqual(await player.client.devices(), []);
  assert.deepEqual(initial, [deviceRequest(token)]);
  assert.deepEqual(restarted, [deviceRequest(rotatedToken)]);
  assert.deepEqual(player.calls, []);
});

test('unsupported, malformed, or stalled local inventory uses the CLI fallback', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t, { cliDevices: [speaker], sleep: async () => {} });
  assert.deepEqual(await client.devices(), [speaker]);
  const malformed = await listen(t, descriptor, socket => socket.end(inventoryReply([speaker, speaker])));
  assert.deepEqual(await client.devices(), [speaker]);
  const wrongReply = await listen(t, descriptor, socket => socket.end('spotifast:now []\n'));
  assert.deepEqual(await client.devices(), [speaker]);
  const stalled = await listen(t, descriptor, () => {});
  assert.deepEqual(await client.devices(), [speaker]);
  for (const requests of [malformed, wrongReply, stalled]) assert.deepEqual(requests, [deviceRequest(token), deviceRequest(token)]);
  assert.deepEqual(calls, Array.from({ length: 8 }, () => ({ exe: executable, args: ['devices', '--raw'] })));
});

test('inventory rechecks portable installation scope on each read and honors a custom executable', windowsOnly, async t => {
  let marker;
  const { client, calls, executable, descriptor } = await fixture(t, { cliDevices: [speaker], sleep: async () => {
    await writeFile(marker, 'spotifast-portable-v1');
  } });
  marker = path.join(path.dirname(executable), 'spotifast-portable.txt');
  const requests = await listen(t, descriptor, socket => socket.end(inventoryReply([])));
  assert.deepEqual(await client.devices(), [speaker]);
  assert.deepEqual(requests, [deviceRequest(token)]);

  const custom = path.join(path.dirname(executable), 'custom', 'spotifast.exe');
  await mkdir(path.dirname(custom));
  await writeFile(custom, '');
  client.configure(custom);
  assert.deepEqual(await client.devices(), [speaker]);
  assert.deepEqual(requests, [deviceRequest(token)]);
  assert.deepEqual(calls, [executable, custom, custom].map(exe => ({ exe, args: ['devices', '--raw'] })));
});

test('configuration invalidation during local inventory prevents a fallback or second read', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t, { sleep: async () => assert.fail('stale read cannot wait') });
  let receive;
  const connected = new Promise(resolve => { receive = resolve; });
  const requests = await listen(t, descriptor, receive);
  const rejected = assert.rejects(client.devices(), error => error.messageKey === 'deviceStale');
  const socket = await connected;
  client.configure(path.join(path.dirname(executable), 'other', 'spotifast.exe'));
  socket.end('spotifast:devices invalid\n');
  await rejected;
  assert.deepEqual(requests, [deviceRequest(token)]);
  assert.deepEqual(calls, []);
});

test('transfer validates the second local inventory before dispatching the existing CLI command', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t, { sleep: async () => {} });
  const replies = [[speaker], [], [], [speaker]];
  const requests = await listen(t, descriptor, socket => socket.end(inventoryReply(replies.shift())));
  await assert.rejects(client.transfer(speaker.id), error => error.messageKey === 'deviceUnavailable');
  assert.deepEqual(calls, []);
  await client.transfer(speaker.id);
  assert.deepEqual(requests, Array.from({ length: 4 }, () => deviceRequest(token)));
  assert.deepEqual(calls, [{ exe: executable, args: ['transfer', '--', speaker.id] }]);
});

test('a missing, malformed, or stalled channel uses the CLI fallback', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t);
  assert.equal((await client.snapshot()).title, 'CLI fallback');
  await writeFile(descriptor, 'invalid');
  assert.equal((await client.snapshot()).title, 'CLI fallback');
  await listen(t, descriptor, socket => socket.end('spotifast:now unexpected\n'));
  assert.equal((await client.snapshot()).title, 'CLI fallback');
  await listen(t, descriptor, () => {});
  assert.equal((await client.snapshot()).title, 'CLI fallback');
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ({ exe: executable, args: ['now-playing', '--raw'] })));
  await listen(t, descriptor, socket => socket.end(`spotifast:now ${snapshot('paused', 'Recovered')}\n`));
  assert.equal((await client.snapshot()).title, 'Recovered');
  assert.equal(calls.length, 4);
});

test('local snapshots and raw status callers share one request and one validation parse', windowsOnly, async t => {
  const { client, calls, descriptor } = await fixture(t);
  const raw = snapshot('playing', 'Local track') + '\n';
  const requests = await listen(t, descriptor, socket => socket.end('spotifast:now ' + raw));
  const parsed = [];
  client.parseSnapshot = input => { parsed.push(input); return parseNowPlaying(input); };
  const rawFirst = client.run(['now-playing', '--raw']);
  const first = client.snapshot();
  assert.equal(client.run(['now-playing', '--raw']), rawFirst);
  const [rawResult, a, b] = await Promise.all([rawFirst, first, client.snapshot()]);
  assert.equal(rawResult, raw);
  assert.deepEqual(a, { ...parseNowPlaying(raw), commandRevision: 0 });
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.deepEqual(parsed, [raw]);
  assert.equal(requests.length, 1);
  assert.deepEqual(calls, []);

  await client.run(['next']);
  const [changed, rawAgain, formatted] = await Promise.all([
    client.snapshot(), client.run(['now-playing', '--raw']), client.run(['now-playing'])
  ]);
  assert.deepEqual(changed, { ...parseNowPlaying(raw), commandRevision: 1 });
  assert.equal(rawAgain, raw);
  assert.equal(formatted, snapshot('paused', 'CLI fallback'));
  assert.deepEqual(parsed, [raw, raw]);
  assert.equal(requests.length, 2);
  assert.deepEqual(calls.map(call => call.args), [['next'], ['now-playing']]);
});

test('coalesced fallback snapshots parse CLI text once without changing the raw contract', windowsOnly, async t => {
  const { client, calls, descriptor } = await fixture(t);
  const badLocal = 'paused\tincomplete\n';
  const requests = await listen(t, descriptor, socket => socket.end('spotifast:now ' + badLocal));
  const parsed = [];
  client.parseSnapshot = input => { parsed.push(input); return parseNowPlaying(input); };
  const goodCli = snapshot('paused', 'CLI fallback');
  const [a, raw, b] = await Promise.all([client.snapshot(), client.run(['now-playing', '--raw']), client.snapshot()]);
  assert.deepEqual(a, { ...parseNowPlaying(goodCli), commandRevision: 0 });
  assert.equal(raw, goodCli);
  assert.deepEqual(a, b);
  assert.deepEqual(parsed, [badLocal, goodCli]);
  assert.equal(requests.length, 1);
  assert.equal(calls.length, 1);

  parsed.length = 0;
  const badCli = 'stale output\n';
  client.executeFile = async (_exe, args) => {
    calls.push({ args });
    return { stdout: badCli };
  };
  const failures = [client.snapshot(), client.snapshot()];
  const rawFallback = client.run(['now-playing', '--raw']);
  await Promise.all(failures.map(failure => assert.rejects(failure, { messageKey: 'unknownResponse' })));
  assert.equal(await rawFallback, badCli);
  assert.deepEqual(parsed, [badLocal, badCli]);
  assert.equal(requests.length, 2);
  assert.equal(calls.length, 2);

  parsed.length = 0;
  await unlink(descriptor);
  assert.equal(await client.run(['now-playing', '--raw']), badCli);
  assert.deepEqual(parsed, []);
  assert.equal(await client.snapshot().catch(error => error.messageKey), 'unknownResponse');
  assert.deepEqual(parsed, [badCli]);
  assert.equal(requests.length, 2);
  assert.equal(calls.length, 4);
});

test('custom and portable executables keep using their own CLI', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t);
  const requests = await listen(t, descriptor, socket => socket.end('spotifast:now stopped\n'));
  assert.equal((await client.snapshot()).state, 'stopped');
  await writeFile(path.join(path.dirname(executable), 'spotifast-portable.txt'), 'spotifast-portable-v1');
  client.configure(executable);
  assert.equal((await client.snapshot()).title, 'CLI fallback');

  const custom = path.join(path.dirname(executable), 'custom.exe');
  await writeFile(custom, '');
  client.configure(custom);
  assert.equal((await client.snapshot()).title, 'CLI fallback');
  assert.equal(requests.length, 1);
  assert.deepEqual(calls.map(call => call.exe), [executable, custom]);
});

test('seek and restart read local status inside the queue and only launch the seek command', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t);
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  const fresh = snapshot('paused', 'Track', { position: '42500' });
  const requests = await listen(t, descriptor, socket => socket.end(`spotifast:now ${fresh}\n`));
  for (const args of [['seek', '10'], ['seek', '-10'], ['seek-to', '0']]) {
    await client.seek(args, { snapshot: sampled, ageMs: 0 });
  }
  assert.deepEqual(requests, Array(3).fill(`${token}\nspotifast:nowplaying\n`));
  assert.deepEqual(calls, ['52', '32', '0'].map(target => ({ exe: executable, args: ['seek-to', target] })));
});

test('seek falls back after missing, malformed or stalled local replies and for portable installations', windowsOnly, async t => {
  const cliStatus = snapshot('paused', 'Track', { position: '42500' });
  const { client, calls, executable, descriptor } = await fixture(t, { cliStatus });
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  const seek = () => client.seek(['seek', '10'], { snapshot: sampled, ageMs: 0 });
  await seek(); // No descriptor.
  const malformed = await listen(t, descriptor, socket => socket.end('spotifast:now unexpected\n'));
  await seek();
  const stalled = await listen(t, descriptor, () => {});
  await seek();
  await writeFile(path.join(path.dirname(executable), 'spotifast-portable.txt'), 'spotifast-portable-v1');
  await seek();
  assert.equal(malformed.length, 1);
  assert.equal(stalled.length, 1);
  assert.deepEqual(calls, Array.from({ length: 4 }, () => [
    { exe: executable, args: ['now-playing', '--raw'] },
    { exe: executable, args: ['seek-to', '52'] }
  ]).flat());
});

test('seek falls back when a playing local snapshot has malformed timing', windowsOnly, async t => {
  const cliStatus = snapshot('paused', 'Track', { position: '42500' });
  const { client, calls, executable, descriptor } = await fixture(t, { cliStatus });
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  const malformed = snapshot('playing', 'Track', { position: 'invalid' });
  let localStatus = malformed;
  const requests = await listen(t, descriptor, socket => socket.end(`spotifast:now ${localStatus}\n`));
  const seek = () => client.seek(['seek', '10'], { snapshot: sampled, ageMs: 0 });
  await seek();

  localStatus = 'stopped';
  await assert.rejects(seek(), { messageKey: 'seekStale' });
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, [
    { exe: executable, args: ['now-playing', '--raw'] },
    { exe: executable, args: ['seek-to', '52'] }
  ]);
});

test('the seek status deadline includes installation and descriptor filesystem reads', windowsOnly, async t => {
  const { executable, descriptor } = await fixture(t);
  const reply = snapshot('playing', 'Track');
  const requests = await listen(t, descriptor, socket => socket.end(`spotifast:now ${reply}\n`));
  for (const slowOperation of ['realpath', 'readFile']) {
    let finish;
    const delayed = new Promise(resolve => { finish = resolve; });
    const files = { access, readFile, realpath };
    const original = files[slowOperation];
    files[slowOperation] = async (...args) => {
      await delayed;
      return original(...args);
    };
    const timeout = setTimeout(finish, 1500);
    try {
      const local = createLocalSnapshotReader({ files });
      await assert.rejects(local(executable, { recheckInstallation: true }), /local seek status timed out/);
    } finally {
      clearTimeout(timeout);
      finish();
    }
  }

  const recovered = createLocalSnapshotReader();
  assert.equal(await recovered(executable), reply + '\n');
  assert.equal(requests.length, 1);
});

test('seek sends no command when neither status transport returns a valid reply', windowsOnly, async t => {
  const { client, calls, executable, descriptor } = await fixture(t, { cliStatus: 'invalid CLI response' });
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  await listen(t, descriptor, socket => socket.end('spotifast:now invalid local response\n'));
  await assert.rejects(client.seek(['seek', '10'], { snapshot: sampled, ageMs: 0 }), { messageKey: 'unknownResponse' });
  assert.deepEqual(calls, [{ exe: executable, args: ['now-playing', '--raw'] }]);
});

test('seek refuses a changed track or device reported by the local status read', windowsOnly, async t => {
  const { client, calls, descriptor } = await fixture(t);
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  let fresh = snapshot('playing', 'New track');
  const requests = await listen(t, descriptor, socket => socket.end(`spotifast:now ${fresh}\n`));
  await assert.rejects(client.seek(['seek', '10'], { snapshot: sampled, ageMs: 0 }), { messageKey: 'seekStale' });
  fresh = snapshot('playing', 'Track', { device: 'New device' });
  await assert.rejects(client.seek(['seek-to', '0'], { snapshot: sampled, ageMs: 0 }), { messageKey: 'seekStale' });
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, []);
});

test('seek rechecks configuration and action validity before falling back after local I/O', windowsOnly, async t => {
  const { client, calls, descriptor } = await fixture(t);
  const sampled = parseNowPlaying(snapshot('playing', 'Track'));
  let valid = true;
  let invalidate = () => client.configure();
  const requests = await listen(t, descriptor, socket => {
    invalidate();
    socket.end('spotifast:now unexpected\n');
  });
  const seek = () => client.seek(['seek', '10'], { snapshot: sampled, ageMs: 0, valid: () => valid });
  await assert.rejects(seek(), { messageKey: 'seekStale' });
  invalidate = () => { valid = false; };
  await assert.rejects(seek(), { messageKey: 'seekStale' });
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, []);
});
