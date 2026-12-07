import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSavedQueueReader } from '../src/saved-queue.mjs';

test('a saved queue supplies artwork only while its playback context is plausible', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'spotifast-saved-queue-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'session.json');
  const executable = path.join(directory, 'spotifast.exe');
  let now = 1_800_000_000_000;
  const read = createSavedQueueReader({ directoryFor: async () => directory, clock: () => now });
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
  const episodeArt = 'https://i.scdn.co/episode';
  now += 1000;
  await save({ ...saved, last_track: item.uri, last_position_ms: 300, last_queue_rows: [
    { type: 'episode', name: 'Episode', uri: 'spotify:episode:next', images: [{ url: episodeArt }] }
  ] });
  assert.deepEqual(await read(executable, { ...transitioned, position: 500 }), [episodeArt]);
  now += 46_000;
  assert.equal(await read(executable, { ...transitioned, position: 46_500 }), undefined);
});
