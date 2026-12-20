import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, open, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSavedQueueReader } from '../src/saved-queue.mjs';

async function waitFor(predicate) {
  const deadline = Date.now() + 2_000;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate(), 'Watcher did not finish processing the save');
}

test('a saved queue supplies artwork only while its playback context is plausible', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'spotifast-saved-queue-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'session.json');
  const executable = path.join(directory, 'spotifast.exe');
  let now = 1_800_000_000_000;
  const { read } = createSavedQueueReader({ directoryFor: async () => directory, clock: () => now });
  const playback = { title: 'Current', artists: 'Artist', device: 'Speaker', duration: 150_000,
    position: 10_000, commandRevision: 0, shuffle: false, repeat: 'off' };
  const url = 'https://i.scdn.co/track';
  const item = { type: 'track', name: 'Next', uri: 'spotify:track:next', album: { images: [{ url }] } };
  const saved = { last_track: 'spotify:track:current', last_position_ms: 10_000, shuffle_on: false,
    repeat: 'off', last_queue_rows: [item] };
  async function save(session) {
    await writeFile(file, JSON.stringify(session));
    await utimes(file, new Date(now), new Date(now));
  }

  assert.equal(await read(executable, playback), undefined);
  await save({ ...saved, last_queue_rows: [] });
  assert.deepEqual(await read(executable, playback), undefined);
  await save(saved);
  assert.deepEqual(await read(executable, playback), [url]);
  assert.equal(await read(executable, { ...playback, position: 0 }), undefined);
  assert.equal(await read(executable, { ...playback, commandRevision: 1 }), undefined);

  const transitioned = { ...playback, title: 'Next', position: 0, commandRevision: 1 };
  assert.equal(await read(executable, transitioned), undefined);
  await save({ ...saved, last_position_ms: 800 });
  assert.equal(await read(executable, transitioned), undefined);
  const episodeArt = 'https://i.scdn.co/episode';
  now += 1000;
  await save({ ...saved, last_track: item.uri, last_position_ms: 300, last_queue_rows: [
    { type: 'episode', name: 'Episode', uri: 'spotify:episode:next', images: [{ url: episodeArt }] }
  ] });
  assert.deepEqual(await read(executable, { ...transitioned, position: 500 }), [episodeArt]);
  now += 46_000;
  assert.equal(await read(executable, { ...transitioned, position: 46_500 }), undefined);
});

test('the watcher coalesces saves and falls back to reads when it stops', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'spotifast-watch-queue-'));
  const file = path.join(directory, 'session.json');
  const temporary = path.join(directory, 'session.tmp');
  const executable = path.join(directory, 'spotifast.exe');
  const fakeWatcher = new EventEmitter();
  let onEvent, callbacks = 0, opens = 0, watches = 0, closes = 0, now = 1_800_000_000_000;
  fakeWatcher.close = () => { closes++; };
  const reader = createSavedQueueReader({ directoryFor: async () => directory, clock: () => now,
    openFile: async pathname => { opens++; return open(pathname); },
    watchDirectory(_path, options, listener) { assert.equal(options.persistent, false); watches++; onEvent = listener; return fakeWatcher; } });
  t.after(async () => { reader.stop(); await rm(directory, { recursive: true, force: true }); });
  const playback = { title: 'Playing', position: 1_000, shuffle: false, repeat: 'off' };
  const changed = () => { callbacks++; };
  async function replace(name, position = 1_000) {
    await writeFile(temporary, JSON.stringify({ last_track: 'spotify:track:current', last_position_ms: position, shuffle_on: false,
      repeat: 'off', last_queue_rows: [{ type: 'track', uri: 'spotify:track:' + name, name, album: { images: [{ url: 'https://i.scdn.co/' + name }] } }] }));
    // Keep file timestamps and the reader on the same clock on Windows.
    now += 1_000;
    await utimes(temporary, new Date(now), new Date(now));
    await rename(temporary, file);
  }
  await replace('first');
  assert.deepEqual(await reader.read(executable, playback, changed), ['https://i.scdn.co/first']);
  for (let poll = 0; poll < 5; poll++) await reader.read(executable, playback, changed);
  assert.equal(opens, 1);
  onEvent('change', 'other.json');
  await delay(45);
  assert.equal(callbacks, 0);

  await replace('second');
  onEvent('rename', 'session.json');
  onEvent('change', 'session.json');
  await waitFor(() => callbacks > 0);
  assert.equal(callbacks, 1);
  assert.deepEqual(await reader.read(executable, playback, changed), ['https://i.scdn.co/second']);
  assert.equal(opens, 2);

  await replace('second', 1_200);
  onEvent('rename', 'session.json');
  await waitFor(() => opens >= 3);
  await reader.read(executable, playback, changed);
  assert.equal(opens, 3);
  assert.equal(callbacks, 1, 'A position-only save does not wake playback');

  await replace('missed-event');
  now += 31_000;
  assert.deepEqual(await reader.read(executable, playback, changed), ['https://i.scdn.co/missed-event']);
  assert.equal(opens, 4);
  assert.equal(watches, 1, 'The periodic check recovers a dropped notification');

  fakeWatcher.emit('error', new Error('watch unavailable'));
  await replace('third');
  assert.deepEqual(await reader.read(executable, playback, changed), ['https://i.scdn.co/third']);
  assert.equal(closes, 1);
  assert.equal(opens, 5);
  assert.equal(watches, 1, 'A failed watcher is retried after a delay');
  onEvent('rename', 'session.json');
  await delay(45);
  assert.equal(callbacks, 1, 'An old watcher cannot wake the runtime');
});

function watchedQueue(t, beforeRead) {
  const watcher = new EventEmitter();
  watcher.close = () => {};
  let onEvent, version = 0, session;
  const reader = createSavedQueueReader({ directoryFor: async () => '.', clock: () => 10_000,
    async openFile() {
      const data = session, openedVersion = version;
      return { async stat() { return { mtimeMs: 10_000, ctimeMs: openedVersion, size: 100 }; },
        async readFile() { await beforeRead?.(openedVersion); return JSON.stringify(data); }, async close() {} };
    },
    watchDirectory(_path, _options, listener) { onEvent = listener; return watcher; } });
  t.after(() => reader.stop());
  function save(track, name, position = 1_000, item = {}, later = []) {
    version++;
    session = { last_track: 'spotify:track:' + track, last_position_ms: position, shuffle_on: false, repeat: 'off',
      last_queue_rows: [{ type: 'track', uri: 'spotify:track:' + name, name, album: { images: [{ url: 'https://i.scdn.co/' + name }] }, ...item }, ...later] };
    onEvent?.('rename', 'session.json');
  }
  return { save, read: (playback, changed) => reader.read('spotifast.exe', playback, changed) };
}

test('the queue head can share the playing title when its artists differ', async t => {
  const { save, read } = watchedQueue(t);
  const playback = { title: 'Intro', artists: 'Current artist', position: 1_000, shuffle: false, repeat: 'off' };
  save('current', 'Intro', 1_000, { artists: [{ name: 'Current artist' }] });
  assert.equal(await read(playback), undefined);
  save('current', 'Intro', 1_000, { artists: [{ name: 'Next artist' }, { name: 'Guest' }] });
  assert.deepEqual(await read(playback), ['https://i.scdn.co/Intro']);
});

test('a stale queue head cannot establish a match when Next is enabled after playback has advanced', async t => {
  const { save, read } = watchedQueue(t);
  const playback = { title: 'Second', position: 1_000, shuffle: false, repeat: 'off' };
  save('first', 'Second');
  assert.equal(await read(playback), undefined);
  save('Second', 'Third');
  assert.deepEqual(await read(playback), ['https://i.scdn.co/Third']);
});

test('enabling Next after multiple skips cannot bind the playing track to the stale session', async t => {
  const { save, read } = watchedQueue(t);
  const third = { type: 'track', uri: 'spotify:track:Third', name: 'Third',
    artists: [{ name: 'Artist' }], duration_ms: 180_000 };
  const playback = { title: 'Third', artists: 'Artist', duration: 180_000, position: 1_000, shuffle: false, repeat: 'off' };
  save('First', 'Second', 500, {}, [third]);
  assert.equal(await read(playback), undefined);
  save('Third', 'Fourth', 1_000, {}, [third]);
  assert.deepEqual(await read(playback), ['https://i.scdn.co/Fourth'], 'The same URI later in the queue is a valid repeat');
});

test('enriching the current track keeps its saved queue and distinguishes a longer recording', async t => {
  const { save, read } = watchedQueue(t);
  const playback = { title: 'Current', position: 1_000, shuffle: false, repeat: 'off' };
  save('current', 'Future');
  assert.deepEqual(await read(playback), ['https://i.scdn.co/Future']);
  const detailed = { ...playback, artists: 'Artist', album: 'Album', duration: 180_000 };
  assert.deepEqual(await read(detailed), ['https://i.scdn.co/Future']);

  save('current', 'Current', 1_000, { uri: 'spotify:track:extended', duration_ms: 240_000,
    artists: [{ name: 'Artist' }], album: { name: 'Album', images: [{ url: 'https://i.scdn.co/Extended' }] } });
  assert.deepEqual(await read(detailed), ['https://i.scdn.co/Extended']);
});

test('an episode with no episode artwork uses the podcast show artwork', async t => {
  const { save, read } = watchedQueue(t);
  const url = 'https://i.scdn.co/show';
  save('current', 'Episode', 1_000, { type: 'episode', uri: 'spotify:episode:next',
    images: [], show: { images: [{ url }] } });
  const playback = { title: 'Current', position: 1_000, shuffle: false, repeat: 'off' };
  assert.deepEqual(await read(playback), [url]);
});

test('a watched session that leads playback is used as soon as the new track is observed', async t => {
  const { save, read } = watchedQueue(t);
  const playback = { title: 'First', position: 1_000, shuffle: false, repeat: 'off', commandRevision: 0 };
  let callbacks = 0;
  const change = () => { callbacks++; };
  save('first', 'Second');
  assert.deepEqual(await read(playback, change), ['https://i.scdn.co/Second']);
  save('Second', 'Third');
  await waitFor(() => callbacks === 1);
  assert.equal(await read(playback, change), undefined);
  assert.equal(await read({ ...playback, commandRevision: 1 }, change), undefined);
  assert.deepEqual(await read({ ...playback, title: 'Second', commandRevision: 1 }, change), ['https://i.scdn.co/Third']);
});

test('a queue change during a position-only read still wakes playback', async t => {
  let reading = false, finish, callbacks = 0;
  const pendingRead = new Promise(resolve => { finish = resolve; });
  const { save, read } = watchedQueue(t, async version => {
    if (version === 2) { reading = true; await pendingRead; }
  });
  t.after(finish);
  const playback = { title: 'First', position: 1_300, shuffle: false, repeat: 'off' };
  const change = () => { callbacks++; };
  save('first', 'Second');
  assert.deepEqual(await read(playback, change), ['https://i.scdn.co/Second']);
  save('first', 'Second', 1_200);
  await waitFor(() => reading);
  save('first', 'Third', 1_300);
  await delay(50);
  finish();
  await waitFor(() => callbacks === 1);
  assert.deepEqual(await read(playback, change), ['https://i.scdn.co/Third']);
});
