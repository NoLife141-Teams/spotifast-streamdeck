import { open } from 'node:fs/promises';
import path from 'node:path';
import { installedDataDirectory } from './local-snapshot.mjs';

// Spotifast periodically saves its resume state while playing. This is a
// snapshot of its queue, so it can briefly lag a skip or a change of device.
const maxAgeMs = 45_000;
const positionToleranceMs = 3_500;
const maxSessionBytes = 4 * 1024 * 1024;

export function createSavedQueueReader({ directoryFor = installedDataDirectory, clock = Date.now } = {}) {
  let filePath, saved, playbackKey, blockedVersion;
  return async function readSavedQueue(executable, playback) {
    try {
      const directory = await directoryFor(executable);
      if (!directory) return;
      const selected = path.join(directory, 'session.json');
      if (filePath !== selected) {
        filePath = selected;
        saved = playbackKey = blockedVersion = undefined;
      }
      const file = await open(selected);
      try {
        const { mtimeMs, ctimeMs, size } = await file.stat();
        if (size <= 0 || size > maxSessionBytes) return;
        const version = `${mtimeMs}/${ctimeMs}/${size}`;
        const key = JSON.stringify([playback.title, playback.artists, playback.duration, playback.device,
          playback.commandRevision, playback.shuffle, playback.repeat]);
        if (playbackKey !== undefined && playbackKey !== key) blockedVersion = saved?.version;
        playbackKey = key;
        if (saved?.version !== version) {
          const session = JSON.parse(await file.readFile('utf8'));
          const item = session.last_queue_rows?.[0];
          const { last_track: track, last_position_ms: position, repeat, shuffle_on: shuffle } = session;
          const images = item?.type === 'episode' ? item.images : item?.album?.images;
          saved = { version, mtimeMs, track, position, repeat, shuffle, uri: item?.uri, title: item?.name,
            images: Array.isArray(images) ? images.map(image => image?.url) : [] };
        }
      } finally {
        await file.close();
      }
    } catch {
      // Absent, unreadable or incompatible session files leave the arrow in place.
      return;
    }

    const age = clock() - saved.mtimeMs;
    const advance = playback.position - saved.position;
    if (saved.version === blockedVersion || age < 0 || age > maxAgeMs ||
        !saved.track || !saved.uri || saved.uri === saved.track || saved.title === playback.title ||
        saved.shuffle !== playback.shuffle || saved.repeat !== playback.repeat ||
        !Number.isFinite(playback.position) || !Number.isFinite(saved.position) ||
        advance < -positionToleranceMs || advance > age + positionToleranceMs) return;
    return saved.images;
  };
}
