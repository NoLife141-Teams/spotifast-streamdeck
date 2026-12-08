import translations from '../streamdeck/ui/i18n.js';
import spotifyLinks from '../streamdeck/ui/spotify.js';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {access} from 'node:fs/promises';
import path from 'node:path';
import { compactArtwork } from './compact-artwork.mjs';
import { createLocalSnapshotReader } from './local-snapshot.mjs';
import { createSavedQueueReader } from './saved-queue.mjs';

class LocalizedError extends Error {
  constructor(messageKey) { super(translations.createTranslator('en')(messageKey)); this.messageKey = messageKey; }
}
var UUID = "rocks.spotifast.streamdeck";
var actions = [
  ["playpause","Play / Pause (icon)","play"],
  ["next","Next","next"],
  ["previous","Previous","previous"],
  ["seekback","Seek backward","previous"],
  ["seekforward","Seek forward","next"],
  ["restart","Restart track","previous"],
  ["nowplaying","Play / Pause with artwork","music"],
  ["volumeup","Volume +","volumeup"],
  ["setvolume","Set volume","volumeup"],
  ["volumedown","Volume −","volumedown"],
  ["mute","Mute","mute"],
  ["shuffle","Shuffle","shuffle"],
  ["repeat","Repeat","repeat"],
  ["like","Favorite","heart"],
  ["playlist","Play Spotify link","playlist"],
  ["open","Open Spotifast","music"],
  ["device","Playback device","music"],
  ["volume","Volume (dial)","volumeup"],
  ["multimedia","Multimedia","music"]
];
function parseNowPlaying(raw) {
  const fields = String(raw).replace(/[\r\n]+$/, "").split("	");
  const [state2, title = "", artists = "", album = "", position = "0", duration3 = "0", volume = "0", shuffle = "", repeat = "off", artUrl = "", saved = "unknown", device = ""] = fields;
  if (!["stopped", "playing", "paused"].includes(state2)) throw new LocalizedError("unknownResponse");
  if (state2 !== "stopped" && fields.length < 9) throw new LocalizedError("incompleteResponse");
  const numeric = (value) => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
  const timing = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  return { state: state2, title, artists, album, position: timing(position), duration: timing(duration3), volume: fields.length > 6 ? Math.min(100, numeric(volume)) : null, shuffle: ["on", "true", "yes", "1"].includes(shuffle), repeat, artUrl, saved, device };
}
function volumeStep(settings2 = {}) {
  const step = Number(settings2.step ?? 5);
  return Number.isFinite(step) ? Math.max(1, Math.min(25, Math.round(step))) : 5;
}
function absoluteVolume(settings = {}) {
  const value = settings.volumePercent;
  const number = value === undefined || String(value).trim() === '' ? 50 : Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 50;
}
function seekSeconds(settings = {}) {
  const value = settings.seekSeconds;
  const number = value === undefined || String(value).trim() === '' ? 10 : Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.min(3600, Math.round(number))) : 10;
}
function seekTrack(snapshot) {
  if (!snapshot || !['playing', 'paused'].includes(snapshot.state) || !snapshot.title ||
    !Number.isSafeInteger(snapshot.duration) || snapshot.duration <= 0 ||
    !Number.isSafeInteger(snapshot.position) || snapshot.position < 0) return undefined;
  return JSON.stringify([snapshot.title, snapshot.artists, snapshot.album, snapshot.artUrl, snapshot.duration, snapshot.device]);
}
function seekTarget(args, snapshot) {
  if (!seekTrack(snapshot)) throw new LocalizedError('seekUnavailable');
  if (!['seek', 'seek-to'].includes(args?.[0]) || !Number.isSafeInteger(Number(args[1])) ||
      (args[0] === 'seek-to' && Number(args[1]) !== 0) || Math.abs(Number(args[1])) > 3600) throw new LocalizedError('unknownAction');
  const target = args[0] === 'seek-to' ? 0 : snapshot.position + Number(args[1]) * 1000;
  return ['seek-to', String(Math.floor(Math.max(0, Math.min(snapshot.duration, target)) / 1000))];
}
function deviceId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new LocalizedError('deviceUnconfigured');
  return value;
}
function parseDevices(raw) {
  let devices;
  try { devices = JSON.parse(String(raw)); } catch { throw new LocalizedError('devicesInvalid'); }
  if (!Array.isArray(devices) || devices.length > 256) throw new LocalizedError('devicesInvalid');
  const ids = new Set();
  return devices.map(device => {
    if (!device || typeof device !== 'object' || typeof device.name !== 'string' || device.name.length > 256 ||
        typeof device.kind !== 'string' || device.kind.length > 64 || typeof device.active !== 'boolean' ||
        typeof device.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(device.id) || ids.has(device.id)) throw new LocalizedError('devicesInvalid');
    ids.add(device.id);
    return { id: device.id, name: device.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), kind: device.kind.replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), active: device.active };
  });
}
function remainingTime(snapshot, elapsedMs = 0) {
  if (!snapshot || snapshot.state === 'stopped' || !Number.isFinite(snapshot.duration) || snapshot.duration <= 0 || !Number.isFinite(snapshot.position)) return undefined;
  const elapsed = snapshot.state === 'playing' && Number.isFinite(elapsedMs) ? Math.max(0, Math.min(5000, elapsedMs)) : 0;
  return Math.max(0, snapshot.duration - Math.max(0, snapshot.position) - elapsed);
}
function spotifyUri(value) {
  const uri = spotifyLinks.spotifyUri(value);
  if (uri) return uri;
  throw new LocalizedError("invalidUri");
}
function commandFor(id, settings2 = {}, ticks, desiredState) {
  if (desiredState !== undefined) {
    if (![0, 1].includes(desiredState)) throw new LocalizedError('unknownAction');
    if (['playpause', 'nowplaying'].includes(id)) return [desiredState ? 'play' : 'pause'];
    if (id === 'shuffle') return ['shuffle', desiredState ? 'on' : 'off'];
    if (id === 'repeat') return ['repeat', desiredState ? 'context' : 'off'];
    if (id === 'like') throw new LocalizedError('unsupportedMultiAction');
  }
  const simple = { playpause: "play-pause", nowplaying: "play-pause", next: "next", previous: "previous", mute: "mute", shuffle: "shuffle", repeat: "repeat", like: "like", open: "show" };
  if (simple[id]) return [simple[id]];
  if (["seekback", "seekforward"].includes(id)) return ["seek", String((id === "seekback" ? -1 : 1) * seekSeconds(settings2))];
  if (id === "device") return ["transfer", deviceId(settings2.deviceId)];
  if (id === "restart") return ["seek-to", "0"];
  if (id === "setvolume") return ["volume", String(absoluteVolume(settings2))];
  if (id === "playlist") return ["play-uri", spotifyUri(settings2.uri)];
  if (id === "volumeup" || id === "volumedown") return [id === "volumeup" ? "volume-up" : "volume-down", String(volumeStep(settings2))];
  if (id === "volume") {
    if (!Number.isFinite(ticks) || !Number.isInteger(ticks)) throw new LocalizedError("unknownRotation");
    return [ticks < 0 ? "volume-down" : "volume-up", String(Math.min(100, Math.abs(ticks) * volumeStep(settings2)))];
  }
  throw new LocalizedError("unknownAction");
}
var CommandQueue = class {
  pending = [];
  active;
  scheduled = false;
  constructor({ now = Date.now, maxPending = 32 } = {}) {
    this.now = now;
    this.maxPending = maxPending;
  }
  run(job, { key, priority = 0, maxWait = 5000, data, merge, renewOnMerge = false, dedupe = false, ordered = false } = {}) {
    const duplicate = dedupe && [this.active, ...this.pending].find(task => task?.key === key);
    if (duplicate) return duplicate.promise;
    const previous = this.pending.at(-1);
    if (merge && !ordered && !previous?.ordered && previous?.key === key && this.now() <= previous.expires) {
      merge(previous.data, data);
      if (renewOnMerge) previous.expires = this.now() + maxWait;
      return previous.promise;
    }
    if (this.pending.length >= this.maxPending) {
      let lowest = -1;
      for (let i = 0; i < this.pending.length; i++) if (!this.pending[i].ordered && (lowest === -1 || this.pending[i].priority < this.pending[lowest].priority)) lowest = i;
      if (lowest === -1 || priority <= this.pending[lowest].priority) return Promise.reject(new LocalizedError('commandQueueBusy'));
      this.pending.splice(lowest, 1)[0].reject(new LocalizedError('commandExpired'));
    }
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    this.pending.push({ job, key, priority, data, promise, resolve, reject, ordered, expires: this.now() + maxWait });
    if (!this.active && !this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => { this.scheduled = false; this.drain(); });
    }
    return promise;
  }
  async drain() {
    if (this.active) return;
    while (this.pending.length) {
      let index = 0;
      // A macro command is a FIFO barrier: neither it nor later work can
      // overtake its predecessors. Interactive transport keeps its priority
      // only within the prefix before the next barrier.
      const barrier = this.pending.findIndex(task => task.ordered);
      const limit = barrier === -1 ? this.pending.length : Math.max(1, barrier);
      for (let i = 1; i < limit; i++) if (this.pending[i].priority > this.pending[index].priority) index = i;
      const task = this.pending.splice(index, 1)[0];
      this.active = task;
      try {
        if (this.now() > task.expires) throw new LocalizedError('commandExpired');
        task.resolve(await task.job(task.data));
      } catch (error) { task.reject(error); }
      this.active = undefined;
    }
  }
  cancelPending() {
    for (const task of this.pending.splice(0)) task.reject(new LocalizedError('commandExpired'));
  }
};
var execute = promisify(execFile);
const deviceRefreshMs = 500;
var Spotifast = class {
  customPath = "";
  cachedPath;
  configuration = 0;
  #readLocalSnapshot = createLocalSnapshotReader();
  #readSavedQueue = createSavedQueueReader();
  #queueWatchRevision = 0;
  #rawStatusPromises = new WeakMap();
  trackRevision = 0;
  constructor({ queue = new CommandQueue(), executeFile = execute, spawnFile = spawn, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    parseSnapshot = parseNowPlaying } = {}) {
    this.queue = queue;
    this.executeFile = executeFile;
    this.spawnFile = spawnFile;
    this.sleep = sleep;
    this.parseSnapshot = parseSnapshot;
  }
  configure(customPath = "") {
    const next = String(customPath).trim();
    if (this.customPath !== next) this.queue.cancelPending();
    this.customPath = next;
    this.cachedPath = void 0;
    this.#readLocalSnapshot = createLocalSnapshotReader();
    this.stopSavedQueueWatch();
    this.#readSavedQueue = createSavedQueueReader();
    this.configuration++;
  }
  async executable() {
    if (this.cachedPath) return this.cachedPath;
    const configuration = this.configuration;
    const candidates = this.customPath ? [this.customPath] : [
      path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Spotifast", "spotifast.exe"),
      path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Spotifast", "spotifast.exe"),
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, "spotifast.exe"))
    ];
    for (const candidate of candidates) {
      if (!path.isAbsolute(candidate) || !candidate.toLowerCase().endsWith(".exe")) continue;
      try {
        await access(candidate);
        if (configuration !== this.configuration) return this.executable();
        this.cachedPath = candidate;
        return candidate;
      } catch {
      }
    }
    if (configuration !== this.configuration) return this.executable();
    throw new LocalizedError("executableMissing");
  }
  run(args, { ordered = false } = {}) {
    const rawStatus = args[0] === 'now-playing' && args.length === 2 && args[1] === '--raw';
    const request = this.#run(args, { ordered, rawStatus });
    if (!rawStatus) return request;

    // Raw callers share the projection of the same queued result.
    let raw = this.#rawStatusPromises.get(request);
    if (!raw) {
      raw = request.then(result => result.raw);
      this.#rawStatusPromises.set(request, raw);
    }
    return raw;
  }
  #run(args, { ordered = false, rawStatus = false } = {}) {
    const volume = ['volume-up', 'volume-down'].includes(args[0]);
    const snapshot = args[0] === 'now-playing';
    const data = { args: [...args] };
    // Absolute volume and mute share the relative-volume FIFO lane.
    // Its distinct queue entry also prevents merging rotations across a mute.
    // Playback controls can still overtake this lane and status reads.
    const options = { data, ordered, priority: snapshot ? -10 : volume || ['mute', 'volume'].includes(args[0]) ? 0 : 20, maxWait: volume && !ordered ? 2500 : 5000 };
    if (volume && !ordered) {
      options.key = args[0];
      data.parts = [{ amount: Number(args[1]), expires: this.queue.now() + options.maxWait }];
      options.renewOnMerge = true;
      options.merge = (previous, next) => {
        previous.parts = previous.parts.filter(part => part.expires >= this.queue.now());
        const last = previous.parts.at(-1), incoming = next.parts[0];
        if (last?.expires === incoming.expires) last.amount = Math.min(100, last.amount + incoming.amount);
        else previous.parts.push(incoming);
      };
    }
    if (snapshot) { options.key = rawStatus ? 'snapshot-raw' : 'snapshot'; options.dedupe = true; }
    return this.queue.run(async ({ args: queuedArgs, parts }) => {
      const exe = await this.executable();
      if (parts) {
        const fresh = parts.filter(part => part.expires >= this.queue.now());
        if (!fresh.length) throw new LocalizedError('commandExpired');
        queuedArgs[1] = String(Math.min(100, fresh.reduce((sum, part) => sum + part.amount, 0)));
      }
      if (['next', 'previous', 'play-uri', 'transfer'].includes(queuedArgs[0])) this.trackRevision++;
      if (rawStatus) {
        try {
          const raw = await this.#readLocalSnapshot(exe);
          if (raw !== undefined) return { raw, parsed: this.parseSnapshot(raw) };
        } catch {
          // The CLI remains compatible with older and unavailable local channels.
        }
      }
      // Only the short-lived status CLI gets the smaller budget; writes stay serialized.
      const { stdout } = await this.executeFile(exe, queuedArgs, { windowsHide: true, timeout: snapshot ? 1000 : 5000, maxBuffer: 1024 * 1024, encoding: "utf8", shell: false });
      return rawStatus ? { raw: stdout } : stdout;
    }, options);
  }
  async readDevicesOnce(exe, current) {
    if (!current()) throw new LocalizedError('deviceStale');
    let devices;
    try {
      const raw = await this.#readLocalSnapshot(exe, { inventory: true, valid: current });
      if (raw !== undefined) devices = parseDevices(raw);
    } catch {
      // Older installations and invalid local replies still use the bounded CLI read.
    }
    if (!current()) throw new LocalizedError('deviceStale');
    if (devices) return devices;

    const result = await this.executeFile(exe, ['devices', '--raw'], { windowsHide: true, timeout: 1000, maxBuffer: 1024 * 1024, encoding: 'utf8', shell: false });
    if (!current()) throw new LocalizedError('deviceStale');
    return parseDevices(result.stdout);
  }
  async readDeviceList(exe, current) {
    // Upstream returns its published cache and requests refresh for NEXT read.
    // It exposes no completion marker; allow a bounded refresh window then read
    // again. Never claim this is an authoritative online-device inventory.
    await this.readDevicesOnce(exe, current);
    await this.sleep(deviceRefreshMs);
    return this.readDevicesOnce(exe, current);
  }
  async devices({ valid = () => true } = {}) {
    const configuration = this.configuration;
    const current = () => configuration === this.configuration && valid();
    const options = { key: 'devices', priority: -10 };
    const exe = await this.queue.run(async () => {
      if (!current()) throw new LocalizedError('deviceStale');
      const selected = await this.executable();
      await this.readDevicesOnce(selected, current);
      return selected;
    }, options);

    // Inspector discovery has no write to guard, so release the shared queue
    // while the player refreshes. Transfer keeps its entire transaction queued.
    await this.sleep(deviceRefreshMs);
    if (!current()) throw new LocalizedError('deviceStale');
    return this.queue.run(() => this.readDevicesOnce(exe, current), options);
  }
  transfer(id, { valid = () => true } = {}) {
    try { deviceId(id); } catch (error) { return Promise.reject(error); }
    const configuration = this.configuration;
    const current = () => configuration === this.configuration && valid();
    return this.queue.run(async () => {
      if (!current()) throw new LocalizedError('deviceStale');
      const exe = await this.executable(), devices = await this.readDeviceList(exe, current);
      const selected = devices.find(device => device.id === id);
      if (!selected) throw new LocalizedError('deviceUnavailable');
      if (!current()) throw new LocalizedError('deviceStale');
      // Reassert the explicit target even if a cached list marks it active.
      this.trackRevision++;
      return (await this.executeFile(exe, ['transfer', '--', id], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8', shell: false })).stdout;
    }, { priority: 20, ordered: true });
  }
  seek(args, { snapshot, ageMs = Infinity, valid = () => true } = {}) {
    // A guarded seek occupies one queue slot for its read + write. Never queue
    // an unguarded absolute position which might land on the following track.
    const expected = seekTrack(snapshot), configuration = this.configuration, revision = this.trackRevision;
    const expires = this.queue.now() + Math.max(0, 5000 - ageMs);
    const current = () => configuration === this.configuration && revision === this.trackRevision &&
      (snapshot.commandRevision === undefined || snapshot.commandRevision === this.trackRevision) && valid() && this.queue.now() <= expires;
    if (!expected || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > 5000) return Promise.reject(new LocalizedError('seekUnavailable'));
    return this.queue.run(async () => {
      if (!current()) throw new LocalizedError('seekStale');
      const exe = await this.executable();
      if (!current()) throw new LocalizedError('seekStale');
      const options = { windowsHide: true, timeout: 1000, maxBuffer: 1024 * 1024, encoding: 'utf8', shell: false };
      let fresh;
      try {
        // The status read and the seek must refer to the same installation.
        const raw = await this.#readLocalSnapshot(exe, { recheckInstallation: true });
        if (raw !== undefined) {
          const candidate = parseNowPlaying(raw);
          if (candidate.state === 'stopped' || seekTrack(candidate)) fresh = candidate;
        }
      } catch {
        // Older or unavailable local channels still use the bounded CLI read.
      }
      if (!fresh) {
        if (!current()) throw new LocalizedError('seekStale');
        fresh = parseNowPlaying((await this.executeFile(exe, ['now-playing', '--raw'], options)).stdout);
      }
      if (!current() || seekTrack(fresh) !== expected) throw new LocalizedError('seekStale');
      // The upstream CLI uses whole seconds, not milliseconds. Clamp before
      // flooring so neither malformed state nor a long seek can overshoot.
      const target = seekTarget(args, fresh);
      return (await this.executeFile(exe, target, { ...options, timeout: 5000 })).stdout;
    }, { priority: 20, ordered: true, maxWait: 2500 });
  }
  stopSavedQueueWatch() { this.#queueWatchRevision++; this.#readSavedQueue.stop(); }
  async snapshot({ includeNextArtwork = false, onSavedQueueChange } = {}) {
    const commandRevision = this.trackRevision;
    const queueWatchRevision = this.#queueWatchRevision;
    const result = await this.#run(['now-playing', '--raw'], { rawStatus: true });
    if (!result.parsed) {
      // Only snapshot consumers need to parse a CLI reply. They share the
      // result (or validation error), while raw callers keep the original text.
      if ('parseError' in result) throw result.parseError;
      try {
        result.parsed = this.parseSnapshot(result.raw);
      } catch (error) {
        result.parseError = error;
        throw error;
      }
    }
    const playback = { ...result.parsed, commandRevision };
    if (includeNextArtwork && queueWatchRevision === this.#queueWatchRevision) {
      if (playback.title && playback.state !== 'stopped' && this.cachedPath) {
        const urls = await this.#readSavedQueue.read(this.cachedPath, playback, onSavedQueueChange);
        playback.nextArtworkUrl = urls?.find(isArtworkUrl);
      } else this.stopSavedQueueWatch();
    }
    return playback;
  }
  open({ ordered = false } = {}) {
    return this.queue.run(async () => {
      const exe = await this.executable();
      // A bare launch starts the app, or surfaces its existing instance. Do not
      // run the GUI through execFile: its timeout would kill a cold launch.
      await new Promise((resolve, reject) => {
        const child = this.spawnFile(exe, [], {
          cwd: path.dirname(exe), detached: true, stdio: "ignore", windowsHide: false, shell: false
        });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    }, { key: 'open', priority: 20, dedupe: !ordered, ordered });
  }
};
function isArtworkUrl(value) {
  try {
    const url2 = new URL(value);
    return url2.protocol === "https:" && !url2.username && !url2.password && !url2.port && ["i.scdn.co", "mosaic.scdn.co", "image-cdn-ak.spotifycdn.com"].includes(url2.hostname);
  } catch {
    return false;
  }
}
var ArtworkCache = class {
  cache = /* @__PURE__ */ new Map();
  pending = new Map();
  controllers = new Map();
  bytes = 0;
  constructor(fetcher = fetch, { maxEntries = 8, maxBytes = 1024 * 1024, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid artwork cache budget');
    this.fetcher = fetcher;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.now = now;
  }
  remember(url, value) {
    const previous = this.cache.get(url);
    if (previous) { this.bytes -= previous.bytes; this.cache.delete(url); }
    const bytes = value ? Buffer.byteLength(value) : 0;
    if (this.maxEntries < 1 || bytes > this.maxBytes) return;
    this.cache.set(url, { value, bytes, expires: this.now() + (value ? 36e5 : 3e4) });
    this.bytes += bytes;
    while (this.cache.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.cache.keys().next().value;
      this.bytes -= this.cache.get(oldest).bytes;
      this.cache.delete(oldest);
    }
  }
  async get(url2) {
    if (!isArtworkUrl(url2)) return void 0;
    const cached2 = this.cache.get(url2);
    if (cached2 && cached2.expires > this.now()) return cached2.value;
    if (this.pending.has(url2)) return this.pending.get(url2);
    const controller = new AbortController();
    const task = this.load(url2, controller.signal).finally(() => {
      if (this.pending.get(url2) === task) { this.pending.delete(url2); this.controllers.delete(url2); }
    });
    this.controllers.set(url2, controller);
    this.pending.set(url2, task);
    return task;
  }
  cancelExcept(...urls) {
    for (const [pendingUrl, controller] of this.controllers) {
      if (urls.includes(pendingUrl)) continue;
      controller.abort();
      this.controllers.delete(pendingUrl);
      this.pending.delete(pendingUrl);
    }
  }
  async load(url2, cancellation = new AbortController().signal) {
    let value;
    try {
      const response = await this.fetcher(url2, { signal: AbortSignal.any([cancellation, AbortSignal.timeout(4e3)]), redirect: "error" });
      cancellation.throwIfAborted();
      if (!response.ok || !response.body) throw new LocalizedError("artworkUnavailable");
      const type = (response.headers.get("content-type") ?? "").split(";")[0];
      if (!["image/jpeg", "image/png", "image/webp"].includes(type)) throw new LocalizedError("artworkFormat");
      const reader = response.body.getReader();
      const chunks = [];
      let bytes = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.length;
        if (bytes > 2 * 1024 * 1024) {
          await reader.cancel();
          throw new LocalizedError("artworkTooLarge");
        }
        chunks.push(part.value);
      }
      cancellation.throwIfAborted();
      const compact = await compactArtwork(Buffer.concat(chunks), type);
      value = `data:${compact.contentType};base64,${compact.bytes.toString("base64")}`;
    } catch {
    }
    // A cancelled request is not an artwork failure and must remain immediately retryable.
    if (cancellation.aborted) return undefined;
    this.remember(url2, value);
    return value;
  }
  isFresh(url, value) {
    // Check the original deadline even when a key already holds this image.
    const cached = this.cache.get(url);
    return !!value && cached?.value === value && cached.expires > (this.now?.() ?? Date.now());
  }
};
function shortText(value, max = 13) {
  const chars = Array.from(String(value));
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
}


export {LocalizedError, UUID, actions, parseNowPlaying, remainingTime, volumeStep, absoluteVolume, seekSeconds, seekTrack, seekTarget, deviceId, parseDevices, spotifyUri, commandFor, CommandQueue, Spotifast, isArtworkUrl, ArtworkCache, shortText};
