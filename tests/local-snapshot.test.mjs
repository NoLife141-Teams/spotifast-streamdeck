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
const snapshot = (state, title) => [state, title, 'Artist', 'Album', '1500', '120000', '45', 'off', 'off', '', 'no', 'Speaker'].join('\t');

async function fixture(t, { useJunction = false } = {}) {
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
  const client = new Spotifast({ executeFile: async (exe, args) => {
    calls.push({ exe, args });
    return { stdout: snapshot('paused', 'CLI fallback') };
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
