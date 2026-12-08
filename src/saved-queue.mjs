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

export function queueArtworkUrls(item) {
  const sources = item?.type === 'episode' ? [item.images, item.show?.images] : [item?.album?.images];
  return sources.flatMap(images => Array.isArray(images) ? images.map(image => image?.url) : []);
}

export function createSavedQueueReader({ directoryFor = installedDataDirectory, clock = Date.now,
  openFile = open, watchDirectory = watch } = {}) {
  let filePath, selectedExecutable, saved, playbackKey, blockedVersion, matchedSession;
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
          const artists = Array.isArray(item?.artists) ? item.artists.map(artist => artist?.name).filter(Boolean).join(', ') : '';
          const album = item?.album?.name;
          const images = queueArtworkUrls(item);
          const cue = JSON.stringify([track, repeat, shuffle, item?.uri, item?.name, artists, album, images]);
          saved = { version, mtimeMs, track, position, repeat, shuffle, uri: item?.uri, title: item?.name, artists, album, images, cue };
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

  function scheduleNotification(active, changed) {
    if (notification) return;
    const timer = notification = setTimeout(async () => {
      if (watcher !== active || notification !== timer) return;
      if (!dirty) { notification = undefined; return; }
      const previous = saved;
      await reload();
      if (watcher !== active || notification !== timer) return;
      notification = undefined;
      if (dirty) scheduleNotification(active, changed);
      // A resume-position save updates the cached snapshot without waking
      // playback, unless a new file can unlock a blocked cover.
      const unblocked = previous && previous.version === blockedVersion && saved?.version !== blockedVersion;
      if (saved?.cue !== previous?.cue || unblocked) changed();
    }, writeDebounceMs);
    timer.unref();
  }

  function subscribe(directory, changed) {
    try {
      // Spotifast replaces session.json atomically, so watch its directory.
      const active = watchDirectory(directory, { persistent: false }, (_event, name) => {
        if (watcher !== active || (name != null && name.toLowerCase() !== 'session.json')) return;
        dirty = true;
        scheduleNotification(active, changed);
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
    let trackKey;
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
          saved = playbackKey = blockedVersion = matchedSession = undefined;
        }
        if (!filePath) return;
        if (!watcher && changed && now >= retryAt) subscribe(directory, changed);
      }
      trackKey = JSON.stringify([playback.title, playback.artists, playback.album, playback.duration]);
      const key = JSON.stringify([trackKey, playback.device, playback.commandRevision, playback.shuffle, playback.repeat]);
      // The watcher may have already read the new track's session before the
      // status sample. Invalidate the last matched version on a transition.
      if (playbackKey !== undefined && playbackKey !== key) blockedVersion = matchedSession?.version;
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
        !saved.track ||
        saved.shuffle !== playback.shuffle || saved.repeat !== playback.repeat ||
        !Number.isFinite(playback.position) || !Number.isFinite(saved.position) ||
        advance < -positionToleranceMs || advance > age + positionToleranceMs) return;
    if (matchedSession) {
      // Status has metadata but no Spotify URI. Reject a change on just one
      // side until both the player and the saved session agree on a transition.
      const sameTrack = matchedSession.key === trackKey;
      const sameSavedTrack = matchedSession.uri === saved.track;
      if (sameTrack !== sameSavedTrack) return;
    }
    matchedSession = { key: trackKey, uri: saved.track, version: saved.version };
    if (!saved.uri || saved.uri === saved.track) return;
    // With no URI in the status, use available metadata to disambiguate identical titles.
    const differentArtists = saved.artists && playback.artists && saved.artists !== playback.artists;
    const differentAlbum = saved.album && playback.album && saved.album !== playback.album;
    if (saved.title === playback.title && !differentArtists && !differentAlbum) return;
    return saved.images;
  }

  return { read, stop() { generation++; detach(); retryAt = 0; } };
}
