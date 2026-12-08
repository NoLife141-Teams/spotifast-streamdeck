import { watch } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { installedDataDirectory } from './local-snapshot.mjs';

// Spotifast periodically saves its resume state while playing. This is a
// snapshot of its queue, so it can briefly lag a skip or a change of device.
const maxAgeMs = 45_000;
const positionToleranceMs = 3_500;
const maxSessionBytes = 4 * 1024 * 1024;
const auditIntervalMs = 30_000;
const writeDebounceMs = 25;

export function createSavedQueueReader({ directoryFor = installedDataDirectory, clock = Date.now,
  openFile = open, watchDirectory = watch } = {}) {
  let filePath, selectedExecutable, saved, playbackKey, blockedVersion;
  let watcher, notification, loading, generation = 0, dirty = true, auditAt = 0, directoryAuditAt = 0, retryAt = 0;

  function detach() {
    const active = watcher;
    watcher = undefined;
    active?.close();
    clearTimeout(notification);
    notification = loading = undefined;
    dirty = true;
  }

  function reload() {
    if (loading) return loading;
    dirty = false;
    auditAt = clock() + auditIntervalMs;
    const selected = filePath;
    const task = Promise.resolve().then(async () => {
      try {
        const file = await openFile(selected);
        try {
          const { mtimeMs, ctimeMs, size } = await file.stat();
          if (loading !== task) return;
          if (size <= 0 || size > maxSessionBytes) { saved = undefined; return; }
          const version = `${mtimeMs}/${ctimeMs}/${size}`;
          if (saved?.version === version) return;
          const session = JSON.parse(await file.readFile('utf8'));
          if (loading !== task) return;
          const item = session.last_queue_rows?.[0];
          const { last_track: track, last_position_ms: position, repeat, shuffle_on: shuffle } = session;
          const artwork = item?.type === 'episode' ? item.images : item?.album?.images;
          const images = Array.isArray(artwork) ? artwork.map(image => image?.url) : [];
          const cue = JSON.stringify([track, repeat, shuffle, item?.uri, item?.name, images]);
          saved = { version, mtimeMs, track, position, repeat, shuffle, uri: item?.uri, title: item?.name, images, cue };
        } finally {
          await file.close();
        }
      } catch {
        // An absent, unreadable or incompatible session leaves the arrow in place.
        if (loading === task) saved = undefined;
      }
    }).finally(() => { if (loading === task) loading = undefined; });
    loading = task;
    return task;
  }

  function subscribe(directory, changed) {
    try {
      // Spotifast replaces session.json atomically, so watch its directory.
      const active = watchDirectory(directory, { persistent: false }, (_event, name) => {
        if (watcher !== active || (name != null && name.toLowerCase() !== 'session.json')) return;
        dirty = true;
        if (notification) return;
        notification = setTimeout(async () => {
          notification = undefined;
          if (watcher !== active || !dirty) return;
          const previous = saved;
          await reload();
          if (watcher !== active) return;
          // A resume-position save updates the cached snapshot without waking
          // playback, unless a new file can unlock a blocked cover.
          const unblocked = previous && previous.version === blockedVersion && saved?.version !== blockedVersion;
          if (saved?.cue !== previous?.cue || unblocked) changed();
        }, writeDebounceMs);
        notification.unref();
      });
      watcher = active;
      const lost = () => {
        if (watcher !== active) return;
        detach();
        retryAt = clock() + auditIntervalMs;
      };
      active.on('error', lost);
      active.on('close', lost);
    } catch {
      retryAt = clock() + auditIntervalMs;
    }
  }

  async function read(executable, playback, changed) {
    const requestedGeneration = generation;
    try {
      const now = clock();
      if (!watcher || selectedExecutable !== executable || now >= directoryAuditAt) {
        const directory = await directoryFor(executable);
        if (requestedGeneration !== generation) return;
        directoryAuditAt = now + auditIntervalMs;
        const selected = directory && path.join(directory, 'session.json');
        if (filePath !== selected || selectedExecutable !== executable) {
          detach();
          retryAt = 0;
          filePath = selected;
          selectedExecutable = executable;
          saved = playbackKey = blockedVersion = undefined;
        }
        if (!filePath) return;
        if (!watcher && changed && now >= retryAt) subscribe(directory, changed);
      }
      const key = JSON.stringify([playback.title, playback.artists, playback.duration, playback.device,
        playback.commandRevision, playback.shuffle, playback.repeat]);
      if (playbackKey !== undefined && playbackKey !== key) blockedVersion = saved?.version;
      playbackKey = key;
      if (!watcher || dirty || now >= auditAt || loading) await reload();
    } catch {
      // Absent, unreadable or incompatible session files leave the arrow in place.
      if (requestedGeneration === generation) saved = undefined;
      return;
    }

    if (!saved || requestedGeneration !== generation) return;
    const age = clock() - saved.mtimeMs;
    const advance = playback.position - saved.position;
    if (saved.version === blockedVersion || age < 0 || age > maxAgeMs ||
        !saved.track || !saved.uri || saved.uri === saved.track || saved.title === playback.title ||
        saved.shuffle !== playback.shuffle || saved.repeat !== playback.repeat ||
        !Number.isFinite(playback.position) || !Number.isFinite(saved.position) ||
        advance < -positionToleranceMs || advance > age + positionToleranceMs) return;
    return saved.images;
  }

  return { read, stop() { generation++; detach(); retryAt = 0; } };
}
