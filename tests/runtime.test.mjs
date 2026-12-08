import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRuntime } from '../src/runtime.mjs';
import { ArtworkRenderer, scrollOffset, transportArtwork } from '../src/artwork.mjs';
import { UUID, LocalizedError, Spotifast } from '../src/core.mjs';

export const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const coverImage = key => 'data:image/png;base64,' + Buffer.from(key).toString('base64');
const textMetrics = new ArtworkRenderer();
function key(id = 'nowplaying', instance = id) {
  return { id: instance, manifestId: UUID + '.' + id, isKey: () => true, states: [], images: [], titles: [], alerts: 0,
    async setState(value) { this.states.push(value); }, async setImage(value) { this.images.push(value); }, async setTitle(value) { this.titles.push(value); }, async showAlert() { this.alerts++; } };
}
function dial(id = 'multimedia', instance = id) {
  return { id: instance, manifestId: UUID + '.' + id, isKey: () => false, feedback: [], alerts: 0,
    async setFeedback(value) { this.feedback.push(value); }, async showAlert() { this.alerts++; } };
}
async function runtime(options = {}) {
  const callbacks = {}, messages = [], warnings = [], errors = [], timeouts = new Map(), animationTimers = new Map();
  const client = { customPath: '', data: { state: 'paused', title: '', artists: '', volume: 50, repeat: 'off', shuffle: false, saved: 'no', artUrl: '' }, calls: [], reads: 0,
    configure(p = '') { this.customPath = p; },
    async snapshot() { this.reads++; if (this.snapshotError) throw this.snapshotError; return { ...this.data }; },
    async run(args) { this.calls.push(args); if (this.runError) throw this.runError; },
    async open() { this.opened = true; if (this.openError) throw this.openError; }
  };
  const sdk = { info: { application: { language: 'en' } }, connect: async () => {}, actions: {},
    settings: { getGlobalSettings: async () => ({ language: 'fr' }), onDidReceiveSettings: cb => callbacks.settings = cb, onDidReceiveGlobalSettings: cb => callbacks.global = cb },
    ui: { onDidAppear: cb => callbacks.uiAppear = cb, onDidDisappear: cb => callbacks.uiDisappear = cb, onSendToPlugin: cb => callbacks.ui = cb, sendToPropertyInspector: async value => { messages.push({ target: sdk.ui.action.id, ...value }); } },
    system: { onSystemDidWakeUp: cb => callbacks.wake = cb }, logger: { info() {}, warn(value) { warnings.push(value); }, error(error) { errors.push(error); } }
  };
  for (const name of ['onWillAppear', 'onWillDisappear', 'onKeyDown', 'onDialRotate', 'onDialDown', 'onTouchTap']) sdk.actions[name] = cb => callbacks[name] = cb;
  const timers = {
    setTimeout(callback, delay) {
      const id = { delay, at: (options.now ?? (() => performance.now()))() + delay };
      if (callback.name === 'onAnimationTimer') animationTimers.set(id, callback);
      else timeouts.set(id, callback);
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); animationTimers.delete(id); },
    setInterval() { assert.fail('Runtime must not schedule periodic catch-up calls'); }
  };
  const artworkRenderer = { async render(image, title, artists, options) { const picture = options.showText === false ? image || 'plain-cover' : 'caption:' + title.replace(/\s+/g, ' ') + '|' + artists + '|' + (image || ''); return picture + (options.playbackFeedback ? '|feedback:' + options.playbackFeedback : ''); } };
  const selectedRenderer = options.artworkRenderer ?? artworkRenderer;
  if (!selectedRenderer.scrollingTextWidths) selectedRenderer.scrollingTextWidths = (...args) => textMetrics.scrollingTextWidths(...args);
  const api = createRuntime(sdk, { client, artwork: { async get() {} }, timers, ...options, artworkRenderer: selectedRenderer });
  await api.start();
  // The SDK updates its current action before notifying runtime listeners.
  const select = action => { const previous = sdk.ui.action; sdk.ui.action = undefined; if (previous) callbacks.uiDisappear({ action: previous }); sdk.ui.action = action; if (action) callbacks.uiAppear({ action }); };
  return { api, client, sdk, callbacks, messages, warnings, errors, select, timeouts, animationTimers };
}

test('opted-in Next keys show the saved queue cover and restore the arrow while it updates or when disabled', async () => {
  const requests = [];
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { requests.push(url); return coverImage(url); } } });
  const regular = key('next', 'regular'), next = key('next', 'artwork'), current = key();
  client.data.title = 'Current';
  client.data.artUrl = 'https://i.scdn.co/current';
  client.data.nextArtworkUrl = 'https://i.scdn.co/next';
  callbacks.onWillAppear({ action: regular, payload: {} });
  callbacks.onWillAppear({ action: next, payload: { settings: { showNextArtwork: true } } });
  callbacks.onWillAppear({ action: current, payload: {} });
  await api.refresh(); await flush();
  assert.equal(next.images.at(-1), transportArtwork(coverImage(client.data.nextArtworkUrl), 'next'));
  assert.ok(current.images.at(-1).includes(coverImage(client.data.artUrl)));
  assert.deepEqual(regular.images, []);
  assert.deepEqual(new Set(requests), new Set([client.data.artUrl, client.data.nextArtworkUrl]));

  client.data.title = 'Next';
  client.data.nextArtworkUrl = undefined;
  await api.refresh(); await flush();
  assert.equal(next.images.at(-1), 'imgs/next.png');
  client.data.nextArtworkUrl = 'https://i.scdn.co/new-next';
  await api.refresh(); await flush();
  assert.equal(next.images.at(-1), transportArtwork(coverImage(client.data.nextArtworkUrl), 'next'));
  callbacks.settings({ action: next, payload: { settings: { showNextArtwork: false } } });
  await api.refresh(); await flush();
  assert.equal(next.images.at(-1), 'imgs/next.png');
  api.stop();
});

test('a queue save replaces the normal poll only while an artwork-enabled Next key is visible', async () => {
  const { api, callbacks, client, timeouts } = await runtime();
  const action = key('next');
  let wake, stopped = 0;
  const snapshot = client.snapshot.bind(client);
  client.snapshot = options => {
    if (options.includeNextArtwork) wake = options.onSavedQueueChange;
    return snapshot();
  };
  client.stopSavedQueueWatch = () => { stopped++; };
  callbacks.onWillAppear({ action, payload: { settings: { showNextArtwork: true } } });
  await flush();
  assert.equal(typeof wake, 'function');
  const before = client.reads;
  wake();
  await flush();
  assert.equal(client.reads, before + 1);
  assert.deepEqual([...timeouts.keys()].map(timer => timer.delay), [1500]);

  callbacks.onWillDisappear({ action });
  assert.equal(stopped, 1);
  wake();
  await flush();
  assert.equal(client.reads, before + 1);
  assert.equal(timeouts.size, 0);
  api.stop();
});

test('a queue save preserves the delayed status check after a playback command', async t => {
  const { api, callbacks, client, timeouts } = await runtime();
  t.after(() => api.stop());
  const action = key('next');
  const snapshot = client.snapshot.bind(client);
  let wake;
  client.snapshot = options => {
    if (options.includeNextArtwork) wake = options.onSavedQueueChange;
    return snapshot();
  };
  callbacks.onWillAppear({ action, payload: { settings: { showNextArtwork: true } } });
  await flush();
  await api.perform({ action, payload: {} }, ['next']);
  const [scheduled] = timeouts.keys();
  assert.equal(scheduled.delay, 250);
  const before = client.reads;
  wake();
  await flush();
  assert.equal(client.reads, before);
  assert.deepEqual([...timeouts.keys()], [scheduled]);
  const runTimer = timeouts.get(scheduled);
  timeouts.delete(scheduled);
  runTimer();
  await flush();
  assert.equal(client.reads, before + 1);
});

test('an artwork-enabled Next key appearing during a plain read primes artwork immediately', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const first = deferred(), requests = [], next = key('next');
  const nextArtworkUrl = 'https://i.scdn.co/next';
  client.snapshot = async ({ includeNextArtwork }) => {
    requests.push(includeNextArtwork);
    if (requests.length === 1) await first.promise;
    return { ...client.data, nextArtworkUrl: includeNextArtwork ? nextArtworkUrl : undefined };
  };
  callbacks.onWillAppear({ action: key('playpause'), payload: {} });
  callbacks.onWillAppear({ action: next, payload: { settings: { showNextArtwork: true } } });
  first.resolve();
  await flush();
  assert.deepEqual(requests, [false, true]);
  assert.equal(next.images.at(-1), transportArtwork(coverImage(nextArtworkUrl), 'next'));
});

test('replacing the only artwork-enabled Next key primes artwork after canceling its queue read', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const first = key('next', 'first'), second = key('next', 'second'), held = deferred();
  const payload = { settings: { showNextArtwork: true } };
  const nextArtworkUrl = 'https://i.scdn.co/next';
  let watchRevision = 0, reads = 0;
  client.stopSavedQueueWatch = () => { watchRevision++; };
  client.snapshot = async ({ includeNextArtwork }) => {
    const requested = watchRevision;
    if (++reads === 1) await held.promise;
    return { ...client.data, nextArtworkUrl: includeNextArtwork && requested === watchRevision ? nextArtworkUrl : undefined };
  };
  callbacks.onWillAppear({ action: first, payload });
  callbacks.onWillDisappear({ action: first });
  callbacks.onWillAppear({ action: second, payload });
  held.resolve();
  await flush();
  assert.equal(reads, 2);
  assert.equal(second.images.at(-1), transportArtwork(coverImage(nextArtworkUrl), 'next'));
});

test('Previous follows observed playback and steps back through confirmed history', async () => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  const action = key('previous');
  client.data = { ...client.data, title: 'First', artUrl: 'cover-first', device: 'Office' };
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');

  client.data.artUrl = '';
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png', 'Changing artwork alone is not a track change');
  for (const [title, artUrl] of [['Second', 'cover-second'], ['Third', 'cover-third']]) {
    Object.assign(client.data, { title, artUrl });
    await api.refresh(); await flush();
  }
  const secondCover = transportArtwork(coverImage('cover-second'), 'previous');
  assert.equal(action.images.at(-1), secondCover);

  await api.perform({ action, payload: {} }, ['previous']);
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), secondCover, 'An unchanged playing track does not consume history');
  Object.assign(client.data, { title: 'Second', artUrl: 'cover-second' });
  await api.refresh(); await flush();
  assert.deepEqual(client.calls, [['previous']]);
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-first'), 'previous'));

  client.data.device = 'Kitchen';
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');
  api.stop();
});

test('Previous keeps its observed cover when language changes and clears it when the executable changes', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  for (const title of ['First', 'Second']) {
    Object.assign(client.data, { title, artUrl: 'cover-' + title, device: 'Office' });
    await api.refresh(); await flush();
  }
  const previousCover = transportArtwork(coverImage('cover-First'), 'previous');
  assert.equal(action.images.at(-1), previousCover);

  callbacks.global({ settings: { language: 'en' } });
  await flush();
  assert.equal(action.images.at(-1), previousCover);

  callbacks.global({ settings: { language: 'en', exePath: 'D:/New/spotifast.exe' } });
  await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');
});

test('Previous distinguishes recordings of different durations and ignores metadata enrichment', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'Song', artists: 'Artist', album: 'Album', duration: null, artUrl: 'cover-original' });
  await api.refresh(); await flush();
  Object.assign(client.data, { duration: 120_000 });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');

  Object.assign(client.data, { duration: 160_000, artUrl: 'cover-extended' });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-original'), 'previous'));
});

test('Previous rewinds when Spotifast refines a cached whole-second duration', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'First', duration: 214_000, artUrl: 'cover-first' });
  await api.refresh(); await flush();

  Object.assign(client.data, { title: 'Second', duration: 220_000, artUrl: 'cover-second' });
  await api.refresh(); await flush();
  Object.assign(client.data, { state: 'playing', duration: 219_864 });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-first'), 'previous'));

  await api.perform({ action, payload: {} }, ['previous']);
  Object.assign(client.data, { title: 'First', duration: 213_970, artUrl: 'cover-first' });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');
});

test('Previous retains the precise duration through a rounded read', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'Song', duration: 219_864, artUrl: 'cover-original' });
  await api.refresh(); await flush();

  client.data.duration = 220_000;
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');

  Object.assign(client.data, { duration: 220_397, artUrl: 'cover-variant' });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-original'), 'previous'));
});

test('Previous distinguishes recordings with different covers and durations that round to the same second', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'Song', artists: 'Artist', album: 'Album', duration: 220_000, artUrl: 'cover-original' });
  await api.refresh(); await flush();

  Object.assign(client.data, { duration: 219_864, artUrl: 'cover-variant' });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-original'), 'previous'));
});

test('Previous distinguishes a different cover after a rounded duration read', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'Song', duration: 219_864, artUrl: 'cover-original' });
  await api.refresh(); await flush();

  client.data.duration = 220_000;
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');

  Object.assign(client.data, { duration: 219_864, artUrl: 'cover-variant' });
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-original'), 'previous'));
});

for (const [repeat, expectedCover] of [['off', 'cover-album'], ['track', 'cover-earlier']]) {
  test(`Previous reconciles a position rollover between matching recordings with repeat ${repeat}`, async t => {
    const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
    t.after(() => api.stop());
    const action = key('previous');
    callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
    const recording = { state: 'playing', title: 'Song', artists: 'Artist', album: 'Album', artUrl: 'cover-album', repeat };

    for (const track of [
      { state: 'playing', title: 'Earlier', duration: 120_000, position: 119_800, artUrl: 'cover-earlier' },
      { ...recording, duration: 220_000, position: 219_800 },
      { ...recording, duration: 219_864, position: 200 }
    ]) {
      Object.assign(client.data, track);
      await api.refresh(); await flush();
    }
    assert.equal(action.images.at(-1), transportArtwork(coverImage(expectedCover), 'previous'));
  });
}

for (const [initialRepeat, nextRepeat] of [['off', 'off'], ['track', 'context']]) {
  test(`Previous distinguishes a same-album recording after manual Next with repeat ${initialRepeat}`, async t => {
    const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
    t.after(() => api.stop());
    const previous = key('previous'), next = key('next');
    callbacks.onWillAppear({ action: previous, payload: { settings: { showPreviousArtwork: true } } });
    callbacks.onWillAppear({ action: next, payload: {} });
    const recording = { state: 'playing', title: 'Song', artists: 'Artist', album: 'Album', artUrl: 'cover-album' };
    for (const track of [
      { state: 'playing', title: 'Earlier', duration: 120_000, position: 100_000, artUrl: 'cover-earlier' },
      { ...recording, duration: 220_000, position: 40_000, repeat: initialRepeat }
    ]) {
      Object.assign(client.data, track);
      await api.refresh(); await flush();
    }
    assert.equal(previous.images.at(-1), transportArtwork(coverImage('cover-earlier'), 'previous'));

    await api.perform({ action: next, payload: {} }, ['next']);
    Object.assign(client.data, { duration: 219_864, position: 200, repeat: nextRepeat });
    await api.refresh(); await flush();
    assert.equal(previous.images.at(-1), transportArtwork(coverImage('cover-album'), 'previous'));
  });
}

test('Previous keeps its cover when restarting a track with a rounded duration', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const previous = key('previous'), restart = key('restart');
  callbacks.onWillAppear({ action: previous, payload: { settings: { showPreviousArtwork: true } } });
  callbacks.onWillAppear({ action: restart, payload: {} });
  const current = { state: 'playing', title: 'Current', artUrl: 'cover-current' };
  for (const track of [
    { state: 'playing', title: 'Earlier', duration: 120_000, position: 100_000, artUrl: 'cover-earlier' },
    { ...current, duration: 219_864, position: 217_000 },
    { ...current, duration: 220_000, position: 219_000 }
  ]) {
    Object.assign(client.data, track);
    await api.refresh(); await flush();
  }
  const earlierCover = transportArtwork(coverImage('cover-earlier'), 'previous');
  assert.equal(previous.images.at(-1), earlierCover);

  client.seek = async (args, options) => {
    assert.deepEqual(args, ['seek-to', '0']);
    assert.ok(options.valid());
    client.data.position = 0;
  };
  await api.perform({ action: restart, payload: {} }, ['seek-to', '0']);
  await api.refresh(); await flush();
  assert.equal(previous.images.at(-1), earlierCover);
});

test('Previous preserves the earlier cover when a neighboring duration arrives without artwork', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  Object.assign(client.data, { title: 'Song', artists: 'Artist', album: 'Album', duration: 220_000, artUrl: 'cover-original' });
  await api.refresh(); await flush();

  Object.assign(client.data, { duration: 219_864, artUrl: '' });
  await api.refresh(); await flush();
  client.data.artUrl = 'cover-variant';
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-original'), 'previous'));
});

test('rapid Previous commands reconcile a track reached between status samples', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  for (const title of ['First', 'Second', 'Third', 'Fourth']) {
    Object.assign(client.data, { title, artUrl: 'cover-' + title });
    await api.refresh(); await flush();
  }
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-Third'), 'previous'));

  await api.perform({ action, payload: {} }, ['previous']);
  await api.perform({ action, payload: {} }, ['previous']);
  Object.assign(client.data, { title: 'Second', artUrl: 'cover-Second' });
  await api.refresh(); await flush();
  assert.deepEqual(client.calls, [['previous'], ['previous']]);
  assert.equal(action.images.at(-1), transportArtwork(coverImage('cover-First'), 'previous'));
});

test('rapid Previous commands prefer the matching duration over a rounded match', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const action = key('previous');
  const original = { title: 'Song', duration: 220_000, artUrl: 'cover-song' };
  callbacks.onWillAppear({ action, payload: { settings: { showPreviousArtwork: true } } });
  for (const track of [
    original,
    { title: 'Interlude', duration: 75_000, artUrl: 'cover-interlude' },
    { ...original, duration: 219_864 },
    { title: 'Latest', duration: 180_000, artUrl: 'cover-latest' }
  ]) {
    Object.assign(client.data, track);
    await api.refresh(); await flush();
  }

  for (let press = 0; press < 3; press++) {
    await api.perform({ action, payload: {} }, ['previous']);
  }
  Object.assign(client.data, original);
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'imgs/previous.png');
});

test('Next offsets a pending rewind when both commands precede the next status sample', async t => {
  const { api, callbacks, client } = await runtime({ artwork: { async get(url) { return coverImage(url); } } });
  t.after(() => api.stop());
  const previous = key('previous'), next = key('next');
  callbacks.onWillAppear({ action: previous, payload: { settings: { showPreviousArtwork: true } } });
  callbacks.onWillAppear({ action: next, payload: {} });
  for (const title of ['First', 'Second', 'Third', 'Fourth']) {
    Object.assign(client.data, { title, artUrl: 'cover-' + title });
    await api.refresh(); await flush();
  }

  await api.perform({ action: previous, payload: {} }, ['previous']);
  await api.perform({ action: previous, payload: {} }, ['previous']);
  await api.perform({ action: next, payload: {} }, ['next']);
  Object.assign(client.data, { title: 'Third', artUrl: 'cover-Third' });
  await api.refresh(); await flush();
  assert.deepEqual(client.calls, [['previous'], ['previous'], ['next']]);
  assert.equal(previous.images.at(-1), transportArtwork(coverImage('cover-Second'), 'previous'));
});

test('warm artwork refreshes skip the renderer and only a new key receives the cached cover', async () => {
  let requests = 0;
  const frames = [];
  const { api, client } = await runtime({ artwork: { async get() { requests++; return 'cover'; } }, artworkRenderer: {
    async render(image, title) { frames.push({ image, title }); return image || 'fallback'; }, scrollingTextWidths: async () => []
  } });
  client.data.artUrl = 'https://i.scdn.co/cover';
  const first = key('nowplaying', 'first'); api.visible.set(first.id, { action: first, settings: {} });
  await api.refresh(); await flush(); frames.length = 0;
  for (let i = 0; i < 20; i++) { await api.refresh(); await flush(); }
  assert.equal(frames.length, 0); assert.equal(requests, 1);
  const firstWrites = first.images.length;
  const added = key('nowplaying', 'added'); api.visible.set(added.id, { action: added, settings: {} });
  frames.length = 0; await api.refresh(); await flush();
  assert.equal(requests, 2); assert.equal(frames.length, 2, 'Only the new key renders its initial frame and the cached cover');
  assert.equal(first.images.length, firstWrites); assert.equal(added.images.at(-1), 'cover'); api.stop();
});

test('Now Playing polls skip held captions but render a changed scroll offset', async () => {
  let clock = 0;
  const frames = [];
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: {
    async render(_cover, _title, _artists, { elapsedMs }) {
      const offset = scrollOffset(120, elapsedMs);
      frames.push(offset);
      return String(offset);
    },
    async scrollingTextWidths() { return [120]; }
  } });
  const action = key();
  client.data.title = 'Long title';
  api.visible.set(action.id, { action, settings: { showRemaining: false } });
  await api.refresh();
  clock = 1500; await api.refresh();
  assert.deepEqual(frames, [0]);
  clock = 2100; await api.refresh();
  assert.deepEqual(frames, [0, scrollOffset(120, 2100)]);
  assert.notEqual(action.images.at(-1), '0');
  api.stop();
});

test('a skipped artwork poll still resets the playback interpolation anchor', async () => {
  let clock = 0;
  const frames = [];
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: {
    async render(_cover, _title, _artists, { positionMs }) {
      frames.push(positionMs);
      return String(positionMs);
    },
    async scrollingTextWidths() { return []; }
  } });
  const action = key();
  Object.assign(client.data, { state: 'playing', title: 'Track', position: 20_000, duration: 120_000 });
  api.visible.set(action.id, { action, settings: { showText: false, showRemaining: false, showElapsed: true } });
  await api.refresh();
  clock = 700; await api.refresh();
  clock = 1000; await api.animate();
  assert.deepEqual(frames, [20_000], 'The new sample starts the displayed second over');
  clock = 1700; await api.animate();
  assert.deepEqual(frames, [20_000, 21_000]);
  api.stop();
});

test('the inspector preview follows changed overlays even when Now Playing skips its render', async () => {
  const renderedPositions = [];
  const { api, client, messages, select } = await runtime({ now: () => 0, artworkRenderer: {
    async render(_cover, _title, _artists, { positionMs }) {
      renderedPositions.push(positionMs);
      return positionMs === undefined ? 'cover' : String(positionMs);
    },
    async scrollingTextWidths() { return []; }
  } });
  const action = key();
  Object.assign(client.data, { title: 'Track', position: 20_000, duration: 120_000 });
  const settings = { showText: false, showRemaining: false };
  api.visible.set(action.id, { action, settings });
  await api.refresh();
  select(action);
  await api.inspectorRequest({ action, payload: { type: 'preview', settings: { ...settings, showElapsed: true } } });
  renderedPositions.length = 0;
  client.data.position = 21_000;
  await api.refresh();
  assert.deepEqual(renderedPositions, [21_000], 'Only the inspector needs the renderer');
  assert.deepEqual(action.images, ['cover']);
  assert.equal(messages.at(-1).image, '21000');
  api.stop();
});

test('artwork retries failures and expired entries without rerendering an unchanged image twice', async () => {
  let requests = 0, image, fresh = false, renders = 0;
  const { api, client } = await runtime({ artwork: {
    async get() { requests++; return image; }, isFresh(url, value) { return fresh && value === image; }
  }, artworkRenderer: { async render(value) { renders++; return value || 'fallback'; }, scrollingTextWidths: async () => [] } });
  const action = key(); api.visible.set(action.id, { action, settings: {} }); client.data.artUrl = 'https://i.scdn.co/cover';
  await api.refresh(); await flush(); assert.equal(requests, 1); assert.equal(action.images.at(-1), 'fallback');
  image = 'cover'; await api.refresh(); await flush(); assert.equal(requests, 2); assert.equal(action.images.at(-1), 'cover');
  renders = 0; await api.refresh(); await flush(); assert.equal(requests, 3); assert.equal(renders, 0);
  fresh = true; await api.refresh(); await flush(); assert.equal(requests, 3);
  fresh = false; image = 'replacement'; renders = 0; await api.refresh(); await flush();
  assert.equal(renders, 1); assert.equal(action.images.at(-1), 'replacement'); api.stop();
});

test('Now Playing updates playback state without resending the same image to an existing key', async () => {
  const { api, client, callbacks } = await runtime();
  const action = key();
  const settings = { scrollText: false, showRemaining: false };
  callbacks.onWillAppear({ action, payload: { settings } });
  await flush();
  assert.deepEqual(action.states, [0]);
  assert.equal(action.images.length, 1);

  client.data.state = 'playing';
  await api.refresh();
  assert.deepEqual(action.states, [0, 1]);
  assert.equal(action.images.length, 1);

  client.data.title = 'New song';
  await api.refresh();
  assert.equal(action.images.length, 2);
  assert.match(action.images.at(-1), /^caption:New song/);

  callbacks.onWillDisappear({ action });
  const replacement = key();
  callbacks.onWillAppear({ action: replacement, payload: { settings } });
  await flush();
  assert.deepEqual(replacement.images, [action.images.at(-1)]);
  api.stop();
});

test('a superseded image write cannot suppress restoring the original image', async () => {
  const { api, client } = await runtime({ artworkRenderer: {
    async render(_cover, title, _artists, { showText }) { return showText ? title : 'Original'; },
    async hasScrollingText() { return false; }
  } });
  const action = key();
  const entry = { action, settings: {} };
  api.visible.set(action.id, entry);
  client.data.title = 'Original';
  await api.refresh();

  const pending = deferred(), sent = deferred();
  action.setImage = async value => {
    action.images.push(value);
    if (value === 'Changed') { sent.resolve(); await pending.promise; }
  };
  client.data.title = 'Changed';
  const stale = api.refresh();
  await sent.promise;
  // An image-only render can overlap a metadata refresh on the same entry.
  entry.settings = { showText: false };
  await api.render(entry);
  assert.deepEqual(action.images, ['Original', 'Changed', 'Original']);

  pending.resolve();
  await stale;
  entry.settings = {};
  await api.render(entry);
  assert.deepEqual(action.images, ['Original', 'Changed', 'Original', 'Changed']);
  api.stop();
});

test('a failed image write is retried on the next refresh', async () => {
  const { api, client, errors } = await runtime();
  const action = key();
  api.visible.set(action.id, { action, settings: {} });
  await api.refresh();
  const sendImage = action.setImage;
  action.setImage = async () => { throw new Error('Image write failed'); };
  client.data.title = 'New song';
  await api.refresh();
  assert.equal(action.images.length, 1);
  assert.equal(errors.at(-1).message, 'Image write failed');
  action.setImage = sendImage;
  await api.refresh();
  assert.equal(action.images.length, 2);
  assert.match(action.images.at(-1), /^caption:New song/);
  api.stop();
});

test('settings render visual changes locally and ignore identical or nonvisual settings', async () => {
  const { api, client, callbacks } = await runtime();
  const first = key('nowplaying', 'first'), other = key('nowplaying', 'other');
  const entry = { action: first, settings: {} };
  api.visible.set(first.id, entry); api.visible.set(other.id, { action: other, settings: {} });
  await api.refresh(); const reads = client.reads, firstWrites = first.images.length, otherWrites = other.images.length;
  callbacks.settings({ action: first, payload: { settings: { showText: true, scrollText: true, captionLayout: 'invalid', playlistUri: 'first' } } }); await flush();
  assert.equal(client.reads, reads); assert.equal(first.images.length, firstWrites); assert.equal(entry.settings.playlistUri, 'first');
  callbacks.settings({ action: first, payload: { settings: { showText: false } } }); await flush();
  assert.equal(client.reads, reads); assert.equal(first.images.length, firstWrites + 1); assert.equal(other.images.length, otherWrites);
  callbacks.settings({ action: first, payload: { settings: { showText: false } } }); await flush();
  assert.equal(client.reads, reads); assert.equal(first.images.length, firstWrites + 1); api.stop();
});

function fireRefresh(timeouts) {
  const scheduled = [...timeouts].find(([id]) => id.delay !== 1000);
  assert.ok(scheduled, 'Expected a scheduled status refresh');
  const [id, callback] = scheduled;
  timeouts.delete(id);
  callback();
  return id.delay;
}

test('six unchanged status polls skip all four static keys after warm-up', async () => {
  let clock = 0, renders = 0;
  const { api, client, timeouts } = await runtime({ now: () => clock });
  const keys = ['next', 'previous', 'playlist', 'restart'].map(id => key(id));
  for (const action of keys) {
    api.visible.set(action.id, { action, get settings() { renders++; return {}; } });
  }
  await api.refresh();
  assert.equal(renders, 4);
  renders = 0;
  const writes = () => keys.reduce((count, action) => count + action.states.length + action.titles.length + action.images.length, 0);
  const initialWrites = writes();
  for (clock = 1500; clock <= 10000; clock += 1500) {
    assert.equal(fireRefresh(timeouts), 1500);
    await flush();
  }
  assert.equal(client.reads, 7);
  assert.equal(renders, 0);
  assert.equal(writes(), initialWrites);
  api.stop();
});

test('polls render only the lightweight keys affected by a playback change', async () => {
  const { api, client } = await runtime();
  const entries = ['next', 'playpause', 'shuffle', 'repeat', 'like', 'volumeup', 'volumedown', 'mute', 'device'].map(id => {
    const action = key(id);
    const entry = { action, settings: {} };
    api.visible.set(id, entry);
    return entry;
  });
  await api.refresh();
  const revisions = () => entries.map(entry => entry.renderRevision);
  const initial = revisions();
  Object.assign(client.data, { title: 'Another song', position: 2000, state: 'stopped', saved: 'unknown' });
  await api.refresh();
  assert.deepEqual(revisions(), initial);

  Object.assign(client.data, { state: 'playing', repeat: 'track', volume: 75, device: 'Speakers' });
  await api.refresh();
  const affected = ['playpause', 'repeat', 'volumeup', 'volumedown', 'mute', 'device'];
  assert.deepEqual(revisions(), initial.map((revision, index) => revision + Number(affected.includes(entries[index].action.id))));
  assert.deepEqual(entries.map(({ action }) => action.titles.at(-1)), ['', '', '', '1', '', '75%', '75%', '75%', 'Speakers']);
  assert.equal(entries[1].action.states.at(-1), 1);
  api.stop();
});

test('mixed pages preserve fresh clock samples, settings renders and connection transitions', async () => {
  let clock = 0;
  const { api, client, callbacks } = await runtime({
    now: () => clock,
    artworkRenderer: { async render(_image, _title, _artists, { positionMs }) { return String(positionMs); } }
  });
  const playlist = key('playlist'), artwork = key();
  Object.assign(client.data, { state: 'playing', title: 'Track', position: 1000, duration: 120000 });
  callbacks.onWillAppear({ action: playlist, payload: { settings: { displayName: 'Original' } } });
  callbacks.onWillAppear({ action: artwork, payload: { settings: { showText: false, showElapsed: true } } });
  await flush();
  assert.deepEqual(playlist.titles, ['Original']);
  assert.equal(artwork.images.at(-1), '1000');

  const playlistEntry = api.visible.get(playlist.id);
  const previousRevision = playlistEntry.renderRevision;
  clock = 1500;
  client.data.position = 5000;
  await api.refresh();
  assert.equal(playlistEntry.renderRevision, previousRevision);
  assert.equal(artwork.images.at(-1), '5000');
  clock = 2500;
  await api.animate();
  assert.equal(artwork.images.at(-1), '6000');

  const next = key('next');
  callbacks.onWillAppear({ action: next, payload: {} });
  await flush();
  assert.deepEqual(next.titles, [''], 'A newly visible key gets an initial render');
  assert.equal(playlistEntry.renderRevision, previousRevision);
  callbacks.settings({ action: playlist, payload: { settings: { displayName: 'Renamed' } } });
  await flush();
  assert.deepEqual(playlist.titles, ['Original', 'Renamed']);

  client.snapshotError = new Error('offline');
  await api.refresh();
  assert.equal(playlist.titles.at(-1), 'Ouvrir\nSpotifast');
  assert.equal(artwork.images.at(-1), 'imgs/music.png');
  client.snapshotError = undefined;
  await api.refresh();
  assert.deepEqual(playlist.titles, ['Original', 'Renamed', 'Ouvrir\nSpotifast', 'Renamed']);
  assert.equal(artwork.images.at(-1), '5000');
  api.stop();
});

test('a lightweight key retries a failed write on an identical status sample', async () => {
  const { api, client, errors } = await runtime();
  const action = key('device');
  api.visible.set(action.id, { action, settings: {} });
  await api.refresh();
  const originalTitle = action.titles.at(-1), sendTitle = action.setTitle;
  action.setTitle = async () => { throw new Error('Title write failed'); };
  client.data.device = 'Headphones';
  await api.refresh();
  assert.deepEqual(action.titles, [originalTitle]);
  assert.equal(errors.at(-1).message, 'Title write failed');
  action.setTitle = sendTitle;
  await api.refresh();
  assert.deepEqual(action.titles, [originalTitle, 'Headphones']);
  api.stop();
});

test('status polling waits until a slow snapshot completes before scheduling another read', async () => {
  let clock = 0;
  const { api, client, callbacks, timeouts, animationTimers } = await runtime({ now: () => clock });
  const waiting = deferred();
  client.snapshot = async () => { client.reads++; return waiting.promise; };
  callbacks.onWillAppear({ action: key('playpause'), payload: {} });
  await flush();
  clock = 10000;
  assert.equal(client.reads, 1);
  assert.equal(timeouts.size, 0);
  assert.equal(animationTimers.size, 0, 'No periodic status interval can request catch-up reads');
  waiting.resolve(client.data); await flush();
  assert.equal(client.reads, 1);
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [1500]);
  client.snapshot = async () => { client.reads++; return client.data; };
  assert.equal(fireRefresh(timeouts), 1500); await flush();
  assert.equal(client.reads, 2);
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [1500]);
  api.stop();
});

test('one pending status read paints all actions in an appearance burst', async () => {
  for (const count of [1, 4, 15]) {
    const { api, client, callbacks, timeouts } = await runtime();
    const pending = deferred();
    client.snapshot = async () => { client.reads++; return pending.promise; };
    const actions = Array.from({ length: count }, (_, index) => key('playpause', String(index)));

    for (const action of actions) callbacks.onWillAppear({ action, payload: {} });
    assert.equal(client.reads, 1, 'The first appearance starts reading immediately');
    pending.resolve({ ...client.data, state: 'playing' });
    await flush();

    assert.equal(client.reads, 1, String(count) + ' actions should share one read');
    for (const action of actions) {
      assert.deepEqual(action.states, [1]);
      assert.deepEqual(action.titles, ['']);
    }
    assert.deepEqual([...timeouts.keys()].map(id => id.delay), [1500]);
    api.stop();
  }
});

test('an appearance during rendering gets a follow-up without finishing the removed context', async () => {
  const { api, client, callbacks, timeouts } = await runtime();
  const pending = deferred(), writing = deferred();
  const removed = key('playpause');
  removed.setState = async value => { removed.states.push(value); writing.resolve(); await pending.promise; };
  client.data.state = 'playing';
  callbacks.onWillAppear({ action: removed, payload: {} });
  await writing.promise;

  callbacks.onWillDisappear({ action: removed });
  const replacement = key('playpause'), added = key('playpause', 'another');
  for (const action of [replacement, added]) callbacks.onWillAppear({ action, payload: {} });
  client.data.state = 'paused';
  pending.resolve();
  await flush();

  assert.equal(client.reads, 2);
  assert.deepEqual(removed.states, [1]);
  assert.deepEqual(removed.titles, []);
  for (const action of [replacement, added]) {
    assert.deepEqual(action.states, [0]);
    assert.deepEqual(action.titles, ['']);
  }
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [1500]);
  api.stop();
});

test('appearances sharing a pending read still use the new configuration after reset', async () => {
  const { api, client, callbacks } = await runtime();
  const pending = deferred(), oldPath = client.customPath, paths = [];
  client.snapshot = async () => {
    paths.push(client.customPath);
    return paths.length === 1 ? pending.promise : { ...client.data, state: 'paused' };
  };
  const actions = [key('playpause'), key('playpause', 'another')];
  for (const action of actions) callbacks.onWillAppear({ action, payload: {} });
  callbacks.global({ settings: { exePath: 'D:/Spotifast/spotifast.exe' } });
  pending.resolve({ ...client.data, state: 'playing' });
  await flush();

  assert.deepEqual(paths, [oldPath, 'D:/Spotifast/spotifast.exe']);
  for (const action of actions) assert.deepEqual(action.states, [0]);
  api.stop();
});

test('appearances sharing an offline read recover on the next scheduled retry', async () => {
  const { api, client, callbacks, timeouts } = await runtime();
  const pending = deferred();
  client.snapshot = async () => {
    client.reads++;
    return client.reads === 1 ? pending.promise : { ...client.data, state: 'playing' };
  };
  const actions = [key('playpause'), key('playpause', 'another')];
  for (const action of actions) callbacks.onWillAppear({ action, payload: {} });
  pending.reject(new Error('offline'));
  await flush();

  assert.equal(client.reads, 1);
  for (const action of actions) assert.deepEqual(action.titles, ['Ouvrir\nSpotifast']);
  assert.equal(fireRefresh(timeouts), 3000);
  await flush();
  assert.equal(client.reads, 2);
  for (const action of actions) {
    assert.deepEqual(action.states, [0, 1]);
    assert.deepEqual(action.titles, ['Ouvrir\nSpotifast', '']);
  }
  for (const action of actions) callbacks.onWillDisappear({ action });
  assert.equal(timeouts.size, 0);
  api.stop();
});

test('offline polling backs off to 30 seconds and a successful retry restores its usual cadence', async () => {
  const { api, client, callbacks, timeouts, warnings } = await runtime();
  client.snapshotError = new Error('offline');
  callbacks.onWillAppear({ action: key('playpause'), payload: {} }); await flush();
  for (const expected of [3000, 6000, 15000, 30000, 30000]) {
    assert.equal(fireRefresh(timeouts), expected); await flush();
  }
  assert.equal(client.reads, 6);
  assert.equal(warnings.length, 1, 'Repeated identical failures do not flood the log');
  client.snapshotError = undefined;
  assert.equal(fireRefresh(timeouts), 30000); await flush();
  assert.equal(fireRefresh(timeouts), 1500); await flush();
  client.snapshotError = new Error('offline');
  fireRefresh(timeouts); await flush();
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [3000]);
  api.stop();
});

test('commands, configuration and wake-up bypass an offline retry delay', async () => {
  const { api, client, callbacks, timeouts } = await runtime();
  const action = key('playpause'); client.snapshotError = new Error('offline');
  callbacks.onWillAppear({ action, payload: {} }); await flush();
  for (let i = 0; i < 3; i++) { fireRefresh(timeouts); await flush(); }
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [30000]);
  await api.perform({ action }, ['pause']);
  assert.deepEqual(client.calls, [['pause']]);
  assert.equal(fireRefresh(timeouts), 250); await flush();
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [3000]);
  for (const request of [() => callbacks.global({ settings: { exePath: 'D:/Spotifast/spotifast.exe' } }), () => callbacks.wake()]) {
    fireRefresh(timeouts); await flush();
    assert.deepEqual([...timeouts.keys()].map(id => id.delay), [6000]);
    const reads = client.reads; request(); await flush();
    assert.equal(client.reads, reads + 1);
    assert.deepEqual([...timeouts.keys()].map(id => id.delay), [3000]);
  }
  api.stop();
});

test('a user refresh during a slow read coalesces into one prompt follow-up', async () => {
  const { api, client, callbacks, timeouts } = await runtime();
  const waiting = deferred(); client.snapshot = async () => { client.reads++; return client.reads === 1 ? waiting.promise : client.data; };
  callbacks.onWillAppear({ action: key('playpause'), payload: {} }); await flush();
  const refreshes = [api.refresh(), api.refresh(), api.refresh()];
  assert.equal(client.reads, 1); waiting.resolve(client.data); await Promise.all(refreshes);
  assert.equal(client.reads, 2);
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [1500]);
  api.stop();
});

test('empty profiles and stop do not rearm polling after an in-flight read settles', async () => {
  const { api, client, callbacks, timeouts, animationTimers } = await runtime();
  assert.equal(timeouts.size, 0, 'An empty profile does not poll');
  const action = key('playpause'), first = deferred();
  client.snapshot = async () => { client.reads++; return first.promise; };
  callbacks.onWillAppear({ action, payload: {} }); await flush();
  callbacks.onWillDisappear({ action }); first.resolve(client.data); await flush();
  assert.equal(timeouts.size, 0); assert.equal(action.states.length, 0);
  const second = deferred(); client.snapshot = async () => { client.reads++; return second.promise; };
  callbacks.onWillAppear({ action, payload: {} }); await flush();
  assert.equal(client.reads, 2);
  callbacks.global({ settings: { language: 'en' } });
  api.stop(); second.reject(new Error('late offline')); await flush();
  assert.equal(client.reads, 2, 'A stopped runtime cannot retry a stale configuration');
  assert.equal(timeouts.size, 0); assert.equal(animationTimers.size, 0);
});

test('a pending scheduled poll lets stale countdowns render once and go idle', async () => {
  let clock = 0;
  const frames = [], waiting = deferred();
  const { api, client, callbacks, timeouts, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { frames.push(options.remainingMs); return String(options.remainingMs); }
  } });
  const action = key(); client.data = { ...client.data, title: 'Hi', state: 'playing', duration: 120000, position: 0 };
  callbacks.onWillAppear({ action, payload: { settings: { showText: false } } }); await flush();
  client.snapshot = async () => { client.reads++; return waiting.promise; };
  clock = 1500; assert.equal(fireRefresh(timeouts), 1500); await flush();
  clock = 6000; await api.animate();
  assert.equal(frames.at(-1), 115000);
  assert.equal(animationTimers.size, 0); assert.equal(timeouts.size, 0);
  const count = frames.length; clock = 8000; await api.animate(); assert.equal(frames.length, count);
  waiting.reject(new Error('timeout')); await flush();
  assert.deepEqual([...timeouts.keys()].map(id => id.delay), [3000]);
  assert.equal(action.titles.at(-1), 'Ouvrir\nSpotifast');
  api.stop();
});

test('labels follow English/French, including wake-up, without changing action settings', async () => {
  const { api, client, callbacks } = await runtime(); const action = key(); api.visible.set(action.id, { action, settings: {} });
  await api.refresh(); assert.equal(action.images.at(-1), 'caption:Aucun morceau||');
  api.configure({ language: 'en' }); await api.refresh(); assert.equal(action.images.at(-1), 'caption:No track||');
  api.configure({ language: 'fr' }); callbacks.wake(); await api.refresh(); assert.equal(action.images.at(-1), 'caption:Aucun morceau||');
  client.snapshotError = new Error('not running'); await api.refresh(); assert.equal(action.titles.at(-1), 'Ouvrir\nSpotifast');
});

test('R01: a failed command invalidates and restores the actual key state', async () => {
  const { api, client } = await runtime(); const action = key('playpause'); client.data.state = 'playing'; api.visible.set(action.id, { action, settings: {} });
  await api.refresh(); assert.equal(action.states.at(-1), 1);
  client.runError = new Error('refused'); await api.perform({ action }, ['play-pause']);
  assert.equal(action.alerts, 1); assert.equal(action.states.at(-1), 1); assert.equal(action.states.length, 2);
  const manifest = JSON.parse(await readFile(new URL('../streamdeck/manifest.json', import.meta.url), 'utf8'));
  for (const item of manifest.Actions.filter(item => item.States.length > 1)) assert.equal(item.DisableAutomaticStates, true);
});

test('R01: successful commands with no state change also force a resync, using one timer', async () => {
  const { api, client, timeouts } = await runtime(); const action = key('playpause'); api.visible.set(action.id, { action, settings: {} }); await api.refresh();
  await api.perform({ action }, ['play-pause']); await api.perform({ action }, ['play-pause']);
  assert.equal(timeouts.size, 1); await api.refresh(); assert.equal(action.states.length, 2); assert.equal(action.states.at(-1), 0);
});

test('R02: Multi Actions issue explicit commands and Favorite is excluded', async () => {
  const { callbacks, client } = await runtime();
  for (const [id, desired, expected] of [['playpause', 1, ['play']], ['playpause', 0, ['pause']], ['nowplaying', 1, ['play']], ['nowplaying', 0, ['pause']], ['shuffle', 1, ['shuffle', 'on']], ['shuffle', 0, ['shuffle', 'off']], ['repeat', 1, ['repeat', 'context']], ['repeat', 0, ['repeat', 'off']]]) {
    callbacks.onKeyDown({ action: key(id), payload: { settings: {}, isInMultiAction: true, userDesiredState: desired } }); await flush(); assert.deepEqual(client.calls.at(-1), expected);
  }
  const action = key('like'); callbacks.onKeyDown({ action, payload: { settings: {}, isInMultiAction: true, userDesiredState: 1 } }); await flush(); assert.equal(action.alerts, 1); assert.equal(client.calls.length, 8);
  const manifest = JSON.parse(await readFile(new URL('../streamdeck/manifest.json', import.meta.url), 'utf8')); assert.equal(manifest.Actions.find(a => a.UUID.endsWith('.like')).SupportedInMultiActions, false);
});

test('artwork playback states remain synchronized without replacing the cover', async () => {
  const { api, client } = await runtime({ artwork: { async get() { return 'cover'; } } });
  const action = key(); api.visible.set(action.id, { action, settings: { showText: false, showRemaining: false } });
  client.data = { ...client.data, title: 'Track', artUrl: 'https://i.scdn.co/cover' };
  for (const [playback, expected] of [['paused', 0], ['playing', 1]]) {
    client.data.state = playback; await api.refresh(); await flush();
    assert.equal(action.states.at(-1), expected);
    assert.equal(action.images.at(-1), 'cover');
  }
  client.runError = new Error('refused'); await api.perform({ action }, ['pause']);
  assert.equal(action.alerts, 1); assert.equal(action.states.at(-1), 1); assert.equal(action.images.at(-1), 'cover');
  client.snapshotError = new Error('offline'); await api.refresh();
  assert.equal(action.states.at(-1), 0); assert.equal(action.images.at(-1), 'imgs/music.png');
  const manifest = JSON.parse(await readFile(new URL('../streamdeck/manifest.json', import.meta.url), 'utf8'));
  const artwork = manifest.Actions.find(item => item.UUID.endsWith('.nowplaying'));
  assert.equal(artwork.States.length, 2); assert.equal(artwork.DisableAutomaticStates, true);
  api.stop();
});

test('artwork animation does not reapply its unchanged playback state', async () => {
  let clock = 0;
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { return String(options.elapsedMs); } } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  client.data = { ...client.data, state: 'playing', title: 'A very long track title' }; await api.refresh();
  const states = action.states.length;
  clock = 2000; await api.animate();
  assert.equal(action.images.at(-1), '2000'); assert.equal(action.states.length, states);
  api.stop();
});

test('R07: errors from another key never enter the currently selected inspector', async () => {
  const { api, messages, select } = await runtime(); select(key('playlist', 'A'));
  await api.performInvalid({ action: key('playlist', 'B') }, new LocalizedError('invalidUri')); assert.equal(messages.length, 0);
  const action = key('playlist', 'A'); await api.performInvalid({ action }, new LocalizedError('invalidUri')); assert.equal(messages.length, 1); assert.equal(messages[0].target, 'A'); assert.match(messages[0].message, /Ajoute un lien/);
});

test('R07: delayed responses cannot cross a selection or a reopen of the same key', async () => {
  const { api, client, messages, select } = await runtime(); const action = key('playlist', 'A'); select(action);
  const old = deferred(); client.snapshot = () => old.promise; const pending = api.inspectorRequest({ action, payload: { type: 'status', requestId: 'old' } }); await flush();
  select(key('playlist', 'B')); select(action); old.resolve({ ...client.data, title: 'Old' }); await pending; assert.equal(messages.length, 0);
});

test('a late disappearance from A preserves the selected B inspector request', async () => {
  const { api, client, sdk, callbacks, messages, select } = await runtime();
  const first = key('playlist', 'A'), current = key('playlist', 'B');
  select(first);
  sdk.ui.action = current; callbacks.uiAppear({ action: current });
  const waiting = deferred(); client.snapshot = () => waiting.promise;
  const pending = api.inspectorRequest({ action: current, payload: { type: 'status', requestId: 'B-status' } });
  await flush();
  callbacks.uiDisappear({ action: first });
  waiting.resolve({ ...client.data, title: 'Current B' }); await pending;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].target, 'B');
  assert.equal(messages[0].requestId, 'B-status');
  api.stop();
});

test('same-action overlapping appearances preserve new requests and discard old-session responses', async () => {
  const { api, client, callbacks, messages, select } = await runtime();
  const action = key('playlist', 'A'); select(action);
  const old = deferred(), current = deferred(); let reads = 0;
  client.snapshot = () => [old, current][reads++].promise;
  const previous = api.inspectorRequest({ action, payload: { type: 'status', requestId: 'old' } });
  await flush();
  // SDK appearance counting retains A when its previous appearance disappears late.
  callbacks.uiAppear({ action });
  const pending = api.inspectorRequest({ action, payload: { type: 'status', requestId: 'current' } });
  await flush(); callbacks.uiDisappear({ action });
  old.resolve(client.data); await previous;
  assert.equal(messages.length, 0);
  current.resolve(client.data); await pending;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].requestId, 'current');
  api.stop();
});

test('closing and reopening the same action discards a delayed response', async () => {
  const { api, client, messages, select } = await runtime();
  const action = key('playlist', 'A'); select(action);
  const waiting = deferred(); client.snapshot = () => waiting.promise;
  const pending = api.inspectorRequest({ action, payload: { type: 'status', requestId: 'closed' } });
  await flush(); select(undefined); select(action);
  waiting.resolve(client.data); await pending;
  assert.equal(messages.length, 0);
  api.stop();
});

test('R07: only the latest request for an inspector may display its result', async () => {
  const { api, client, messages, select } = await runtime(); const action = key('playlist', 'A'); select(action); const old = deferred(), recent = deferred(); let index = 0;
  client.snapshot = () => [old, recent][index++].promise;
  const first = api.inspectorRequest({ action, payload: { type: 'status', requestId: 1 } }); await flush(); const second = api.inspectorRequest({ action, payload: { type: 'status', requestId: 2 } }); await flush();
  recent.resolve({ ...client.data, title: 'Current' }); await second; old.resolve({ ...client.data, title: 'Old' }); await first;
  assert.equal(messages.length, 1); assert.equal(messages[0].requestId, 2); assert.equal(messages[0].trackTitle, 'Current');
});

test('R08/R09: open failures and CLI failures report their real localized cause', async () => {
  const { api, client, messages, select } = await runtime(); const action = key('open'); select(action);
  client.openError = new LocalizedError('executableMissing'); await api.inspectorRequest({ action, payload: { type: 'open', requestId: 1 } });
  assert.equal(messages.at(-1).messageKey, 'executableMissing'); assert.match(messages.at(-1).message, /introuvable/);
  client.openError = undefined;
  for (const [error, expected] of [[new LocalizedError('incompleteResponse'), 'incompleteResponse'], [Object.assign(new Error('timeout'), { killed: true }), 'commandTimeout'], [new Error('offline'), 'commandFailed']]) {
    client.snapshotError = error; await api.inspectorRequest({ action, payload: { type: 'status', requestId: expected } }); assert.equal(messages.at(-1).messageKey, expected);
  }
  client.snapshotError = undefined; await api.inspectorRequest({ action, payload: { type: 'open', requestId: 3 } }); assert.equal(messages.at(-1).messageKey, 'connected'); assert.equal(messages.at(-1).requestId, 3);
});

test('R11: pending artwork does not hold metadata polling and stale covers are discarded', async () => {
  const old = deferred(), current = deferred(); const { api, client } = await runtime({ artwork: { get: url => url.endsWith('/old') ? old.promise : current.promise } });
  const cover = key(), transport = key('playpause'); api.visible.set(cover.id, { action: cover, settings: { showText: false } }); api.visible.set(transport.id, { action: transport, settings: {} });
  client.data = { ...client.data, state: 'playing', artUrl: 'https://i.scdn.co/old' }; await api.refresh(); await flush(); assert.equal(transport.states.at(-1), 1);
  client.data = { ...client.data, state: 'paused', title: 'New', artUrl: 'https://i.scdn.co/new' }; await api.refresh(); await flush(); assert.equal(transport.states.at(-1), 0); assert.equal(client.reads, 2);
  old.resolve('old-cover'); await flush(); assert.ok(!cover.images.includes('old-cover'));
  current.resolve('new-cover'); await flush(); assert.equal(cover.images.at(-1), 'new-cover');
});

test('artwork checkbox and new profiles use the current cover without native title wrapping', async () => {
  const { api, client } = await runtime({ artwork: { async get() { return 'cover'; } } }); client.data = { ...client.data, title: 'Perfect', artists: 'Kaley, LYON', artUrl: 'https://i.scdn.co/cover' };
  const action = key(); const entry = { action, settings: {} }; api.visible.set(action.id, entry); await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'caption:Perfect|Kaley, LYON|cover'); assert.equal(action.titles.at(-1), '');
  entry.settings.showText = false; await api.refresh(); assert.equal(action.images.at(-1), 'cover');
});

test('a delayed render is discarded when its action disappears', async () => {
  const delayed = deferred(); const { api, callbacks } = await runtime({ artworkRenderer: { render: () => delayed.promise } }); const action = key(); api.visible.set(action.id, { action, settings: {} });
  const pending = api.refresh(); await flush(); callbacks.onWillDisappear({ action }); delayed.resolve('old-image'); await pending; assert.equal(action.images.length, 0);
});

test('Favorite follows the saved track state and never confirms a failed change', async () => {
  const { api, client, callbacks } = await runtime();
  const action = key('like'); api.visible.set(action.id, { action, settings: {} });
  client.data.saved = 'no'; await api.refresh(); assert.equal(action.states.at(-1), 0);
  callbacks.onKeyDown({ action, payload: { settings: {} } }); await flush();
  assert.deepEqual(client.calls, [['like']]);
  assert.equal(action.states.at(-1), 0, 'An unconfirmed command must not fill the heart');
  client.data.saved = 'yes'; await api.refresh(); assert.equal(action.states.at(-1), 1);
  client.runError = new Error('refused'); await api.perform({ action }, ['like']);
  assert.equal(action.alerts, 1); assert.equal(action.states.at(-1), 1);
  client.runError = undefined; client.data.saved = 'no'; client.data.title = 'Next track';
  await api.refresh(); assert.equal(action.states.at(-1), 0);
});

test('artwork stays clear at rest and controls playback when all optional overlays are hidden', async () => {
  const { api, client, callbacks, animationTimers } = await runtime({ artwork: { async get() { return 'cover'; } } });
  const action = key();
  const settings = { showText: false, scrollText: false, showRemaining: false };
  api.visible.set(action.id, { action, settings });
  client.data = { ...client.data, state: 'paused', title: 'Track', artUrl: 'https://i.scdn.co/cover' };
  await api.refresh(); await flush();
  assert.equal(action.images.at(-1), 'cover');
  assert.equal(animationTimers.size, 0);
  callbacks.onKeyDown({ action, payload: { settings } }); await flush();
  assert.deepEqual(client.calls, [['play-pause']]);
  client.data.state = 'playing'; await api.refresh();
  assert.equal(action.images.at(-1), 'cover|feedback:playing');
  client.snapshotError = new Error('offline'); await api.refresh();
  assert.equal(action.images.at(-1), 'imgs/music.png');
  assert.equal(action.titles.at(-1), 'Ouvrir\nSpotifast');
});

test('playback feedback waits for confirmation, fades, and restores hidden-overlay artwork without CLI reads', async () => {
  let clock = 0;
  const { api, client, timeouts, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: { showText: false, scrollText: false, showRemaining: false } });
  client.data = { ...client.data, state: 'playing', title: 'Track' };
  const frame = () => JSON.parse(action.images.at(-1));
  await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  await api.perform({ action }, ['play-pause']); await api.refresh();
  assert.equal(frame().playbackFeedback, undefined, 'Command acceptance is not playback confirmation');
  client.data.state = 'paused'; await api.refresh();
  assert.equal(frame().playbackFeedback, 'paused'); assert.equal(frame().feedbackOpacity, 1);
  assert.equal(animationTimers.size, 1);
  const reads = client.reads;
  clock = 900; await api.animate(); assert.equal(frame().feedbackOpacity, 0.5);
  const [expiryId, expiry] = [...timeouts].find(([id]) => id.delay === 1000);
  clock = 1000; timeouts.delete(expiryId); expiry(); await flush();
  assert.equal(frame().playbackFeedback, undefined);
  assert.equal(client.reads, reads, 'Restoring the artwork must not query the player');
  assert.equal(animationTimers.size, 0);
  await api.perform({ action }, ['play-pause']); client.data.state = 'playing'; await api.refresh();
  assert.equal(frame().playbackFeedback, 'playing');
  expiry(); await flush(); assert.equal(frame().playbackFeedback, 'playing', 'An older expiry cannot clear newer feedback');
  clock = 2000; await api.animate(); assert.equal(frame().playbackFeedback, undefined);
  assert.ok(![...timeouts.keys()].some(id => id.delay === 1000));
  api.stop(); assert.equal(timeouts.size, 0); assert.equal(animationTimers.size, 0);
});

test('external changes, failed commands, expired confirmations and configuration changes never show success feedback', async () => {
  let clock = 0;
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  const frame = () => JSON.parse(action.images.at(-1));
  client.data.title = 'Track'; await api.refresh();
  client.data.state = 'playing'; await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  client.runError = new Error('refused'); await api.perform({ action }, ['play-pause']);
  assert.equal(action.alerts, 1); assert.equal(frame().playbackFeedback, undefined);
  client.runError = undefined; await api.perform({ action }, ['play-pause']);
  clock = 6000; client.data.state = 'paused'; await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  const delayed = deferred(); client.run = () => delayed.promise;
  const pending = api.perform({ action }, ['play-pause']); await flush();
  client.data.state = 'playing'; await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  api.configure({ language: 'en' }); delayed.resolve(); await pending; await api.refresh();
  assert.equal(frame().playbackFeedback, undefined);
  api.stop();
});

test('explicit playback commands only confirm their requested state', async () => {
  for (const [command, target, opposite] of [['play', 'playing', 'paused'], ['pause', 'paused', 'playing']]) {
    const { api, client } = await runtime({ artworkRenderer: { async render(image, title, artists, options) { return JSON.stringify(options); } } });
    const artwork = key(); api.visible.set(artwork.id, { action: artwork, settings: {} });
    const transport = key('playpause');
    const frame = () => JSON.parse(artwork.images.at(-1));
    client.data = { ...client.data, title: 'Track', state: target }; await api.refresh();
    await api.perform({ action: transport }, [command]);
    client.data.state = opposite; await api.refresh();
    assert.equal(frame().playbackFeedback, undefined, 'An external change away from the requested state must not confirm the command');
    await api.perform({ action: transport }, [command]);
    await api.refresh(); assert.equal(frame().playbackFeedback, undefined, 'Command acceptance must still wait for its requested playback state');
    client.data.state = target; await api.refresh();
    assert.equal(frame().playbackFeedback, target, 'The matching state change must confirm the explicit command');
    api.stop();
  }
});

test('rapid presses, profile changes and new tracks cannot replay an old playback confirmation', async () => {
  let clock = 0;
  const { api, client, callbacks, timeouts } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  const frame = () => JSON.parse(action.images.at(-1));
  client.data = { ...client.data, title: 'Track', state: 'playing' }; await api.refresh();
  const first = deferred(), second = deferred(); let call = 0;
  client.run = () => (++call === 1 ? first.promise : second.promise);
  const oldPress = api.perform({ action }, ['play-pause']); await flush();
  client.data.state = 'paused'; await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  const recentPress = api.perform({ action }, ['play-pause']); await flush();
  client.data.state = 'playing'; second.resolve(); await recentPress; await api.refresh();
  assert.equal(frame().playbackFeedback, 'playing');
  const expiry = [...timeouts].find(([id]) => id.delay === 1000)[1];
  first.resolve(); await oldPress; await api.refresh(); assert.equal(frame().playbackFeedback, 'playing');
  callbacks.onWillDisappear({ action });
  assert.ok(![...timeouts.keys()].some(id => id.delay === 1000));
  callbacks.onWillAppear({ action, payload: { settings: {} } }); await api.refresh();
  expiry(); await flush(); assert.equal(frame().playbackFeedback, undefined);
  client.run = async () => {};
  await api.perform({ action }, ['play-pause']); client.data.state = 'paused'; await api.refresh();
  assert.equal(frame().playbackFeedback, 'paused');
  client.data.title = 'New track'; await api.refresh(); assert.equal(frame().playbackFeedback, undefined);
  const late = deferred(); client.run = () => late.promise;
  const stoppedPress = api.perform({ action }, ['play-pause']); await flush(); api.stop();
  late.resolve(); await stoppedPress; assert.equal(timeouts.size, 0);
});

test('animation advances captions and countdown without extra CLI reads, and resets for a new track', async () => {
  let clock = 1000;
  const frames = [];
  const { api, client, callbacks, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push({ title, ...options }); return JSON.stringify([title, options]); } } });
  client.data = { ...client.data, state: 'playing', title: 'Very long title', artists: 'Very long artist', position: 10000, duration: 120000 };
  const action = key(); callbacks.onWillAppear({ action, payload: { settings: {} } }); await api.refresh();
  const reads = client.reads;
  assert.equal(frames.at(-1).elapsedMs, 0);
  assert.equal(frames.at(-1).remainingMs, 110000);
  assert.equal(animationTimers.size, 1);
  const titles = action.titles.length;
  clock += 3200; await api.animate();
  assert.equal(frames.at(-1).elapsedMs, 3200);
  assert.equal(frames.at(-1).remainingMs, 106800);
  assert.equal(client.reads, reads);
  assert.equal(action.titles.length, titles, 'Animation should update only the image');
  client.data = { ...client.data, title: 'New title', position: 0 }; await api.refresh();
  assert.equal(frames.at(-1).elapsedMs, 0);
  assert.equal(frames.at(-1).remainingMs, 120000);
  callbacks.onWillDisappear({ action }); assert.equal(animationTimers.size, 0);
  api.stop(); assert.equal(animationTimers.size, 0);
});

test('paused countdown is stable; timer, text and animation can be disabled independently', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, callbacks, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); } } });
  const action = key(); const entry = { action, settings: { showText: false } }; api.visible.set(action.id, entry);
  client.data = { ...client.data, state: 'paused', title: 'Paused', position: 10000, duration: 120000 };
  await api.refresh(); clock += 4000; await api.animate();
  assert.equal(frames.at(-1).remainingMs, 110000); assert.equal(frames.at(-1).showText, false);
  callbacks.settings({ action, payload: { settings: { showText: true, scrollText: false, showRemaining: false } } }); await api.refresh();
  assert.equal(frames.at(-1).scrollText, false); assert.equal(frames.at(-1).remainingMs, undefined);
  assert.equal(animationTimers.size, 0);
  client.snapshotError = new Error('offline'); await api.refresh(); const count = frames.length; await api.animate(); assert.equal(frames.length, count);
  api.stop();
});

test('artwork defaults to one line and resets scrolling when its layout changes', async () => {
  let clock = 1000;
  const frames = [];
  const { api, callbacks, client } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  client.data = { ...client.data, title: 'A very long track title', artists: 'Artist' };
  await api.refresh(); assert.equal(frames.at(-1).captionLayout, 'compact');
  clock += 5000; await api.animate(); assert.equal(frames.at(-1).elapsedMs, 5000);
  callbacks.settings({ action, payload: { settings: { captionLayout: 'twoLines' } } });
  await api.refresh();
  assert.equal(frames.at(-1).captionLayout, 'twoLines'); assert.equal(frames.at(-1).elapsedMs, 0);
  callbacks.settings({ action, payload: { settings: { captionLayout: 'invalid' } } });
  await api.refresh(); assert.equal(frames.at(-1).captionLayout, 'compact');
  assert.equal(client.calls.length, 0, 'Layout changes must not send playback commands');
  api.stop();
});

test('slow animation frames are not queued and cannot overwrite a newer track', async () => {
  const waiting = deferred(); let delayed = false, clock = 0;
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: { render: (image, title) => delayed ? waiting.promise : Promise.resolve(title) } });
  const action = key(); api.visible.set(action.id, { action, settings: {} }); client.data.title = 'A very long old track title'; await api.refresh();
  delayed = true; clock = 2000; const first = api.animate(); const second = api.animate(); assert.equal(first, second); await flush();
  delayed = false; client.data.title = 'A very long new track title'; await api.refresh(); waiting.resolve('Stale'); await first;
  assert.equal(action.images.at(-1), 'A very long new track title'); assert.ok(!action.images.includes('Stale')); api.stop();
});

test('short paused captions stay idle and a playing countdown runs once per second', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  const periods = () => [...animationTimers.keys()].map(timer => timer.delay);
  client.data = { ...client.data, state: 'paused', title: 'Hi', position: 10000, duration: 120000 };
  await api.refresh(); assert.deepEqual(periods(), []);
  const pausedFrames = frames.length;
  clock = 2000; await api.animate(); assert.equal(frames.length, pausedFrames);
  client.data.state = 'playing'; await api.refresh(); assert.deepEqual(periods(), [1000]);
  const reads = client.reads, playingFrames = frames.length;
  clock = 3000; await api.animate(); assert.equal(frames.length, playingFrames + 1);
  // Even when invoked more often, a timer-only entry is throttled to one frame per second.
  clock = 3500; await api.animate(); assert.equal(frames.length, playingFrames + 1);
  clock = 4000; await api.animate(); assert.equal(frames.at(-1).remainingMs, 108000);
  assert.equal(client.reads, reads);
  client.data.state = 'paused'; await api.refresh(); assert.deepEqual(periods(), []);
  api.stop(); assert.equal(animationTimers.size, 0);
});

test('layout, track and visibility changes enable only necessary scrolling', async () => {
  const { api, client, callbacks, animationTimers } = await runtime({ now: () => 0 });
  const action = key();
  const periods = () => [...animationTimers.keys()].map(timer => timer.delay);
  client.data = { ...client.data, title: 'WWWW', artists: 'WWWW' };
  callbacks.onWillAppear({ action, payload: { settings: { captionLayout: 'twoLines' } } }); await api.refresh();
  assert.deepEqual(periods(), []);
  callbacks.settings({ action, payload: { settings: { captionLayout: 'compact' } } }); await api.refresh();
  assert.deepEqual(periods(), [1900]);
  callbacks.settings({ action, payload: { settings: { captionLayout: 'compact', scrollText: false } } }); await api.refresh();
  assert.deepEqual(periods(), []);
  callbacks.settings({ action, payload: { settings: { showText: false } } }); await api.refresh();
  assert.deepEqual(periods(), []);
  callbacks.settings({ action, payload: { settings: {} } }); await api.refresh(); assert.deepEqual(periods(), [1900]);
  client.data = { ...client.data, title: 'Hi', artists: '' }; await api.refresh(); assert.deepEqual(periods(), []);
  client.data.title = 'A very long new track title'; await api.refresh(); assert.deepEqual(periods(), [1900]);
  callbacks.onWillDisappear({ action }); assert.deepEqual(periods(), []);
  api.stop();
});

test('changing language remeasures the localised empty-track caption', async () => {
  const { api, client, animationTimers } = await runtime({ now: () => 0 });
  const action = key();
  api.visible.set(action.id, { action, settings: {} });
  client.data = { ...client.data, state: 'stopped', title: '', artists: '' };
  const periods = () => [...animationTimers.keys()].map(timer => timer.delay);

  api.configure({ language: 'en' });
  await api.refresh();
  assert.deepEqual(periods(), []);

  api.configure({ language: 'fr' });
  await api.refresh();
  assert.deepEqual(periods(), [1900]);

  api.configure({ language: 'en' });
  await api.refresh();
  assert.deepEqual(periods(), []);
  api.stop();
});

async function runAnimationTimers(animationTimers, stop, setClock) {
  const wakeups = [];
  while (animationTimers.size) {
    assert.equal(animationTimers.size, 1);
    const [[timer, callback]] = animationTimers;
    if (timer.at > stop) break;
    animationTimers.delete(timer);
    setClock(timer.at);
    wakeups.push(timer.at);
    await callback();
  }
  setClock(stop);
  return wakeups;
}

test('a failed first caption write is retried without waiting for another poll', async () => {
  let clock = 0;
  const { api, client, errors, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return String(scrollOffset(72, options.elapsedMs)); },
    async scrollingTextWidths() { return [72]; }
  } });
  const action = key();
  const setImage = action.setImage.bind(action);
  let fail = true;
  action.setImage = async image => {
    if (fail) {
      fail = false;
      throw new Error('Image write failed');
    }
    await setImage(image);
  };
  api.visible.set(action.id, { action, settings: { showRemaining: false } });
  client.data.title = 'A scrolling caption';
  await api.refresh();
  const reads = client.reads;
  assert.deepEqual(action.images, []);
  assert.equal(errors.at(-1)?.message, 'Image write failed');
  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(100), [100]);
  assert.deepEqual(action.images, ['0']);
  assert.deepEqual(await advance(1800), []);
  assert.equal(client.reads, reads);
  api.stop();
});

test('a failed preview write is retried during an otherwise stationary caption hold', async () => {
  let clock = 0;
  const { api, client, sdk, messages, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return String(scrollOffset(72, options.elapsedMs)); },
    async scrollingTextWidths() { return [72]; }
  } });
  const action = key();
  const settings = { showRemaining: false };
  api.visible.set(action.id, { action, settings });
  client.data.title = 'A scrolling caption';
  await api.refresh();
  select(action);
  const send = sdk.ui.sendToPropertyInspector;
  sdk.ui.sendToPropertyInspector = async () => { throw new Error('Preview write failed'); };
  await assert.rejects(api.inspectorRequest({ action, payload: { type: 'preview', settings } }), /Preview write failed/);
  sdk.ui.sendToPropertyInspector = send;
  assert.deepEqual(messages, []);

  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(100), [100]);
  assert.deepEqual(messages.map(message => message.image), ['0']);
  assert.deepEqual(await advance(1800), []);
  api.stop();
});

test('a rejected preview write does not end animation while the key write is pending', async () => {
  let clock = 0;
  const { api, client, sdk, errors, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return String(scrollOffset(72, options.elapsedMs)); },
    async scrollingTextWidths() { return [72]; }
  } });
  const action = key();
  const settings = { showRemaining: false };
  api.visible.set(action.id, { action, settings });
  client.data.title = 'A scrolling caption';
  await api.refresh();
  select(action);
  await api.inspectorRequest({ action, payload: { type: 'preview', settings } });

  const waiting = deferred();
  action.setImage = () => waiting.promise;
  sdk.ui.sendToPropertyInspector = async () => { throw new Error('Preview write failed'); };
  const [[timer, callback]] = animationTimers;
  clock = timer.at;
  animationTimers.delete(timer);
  const frame = callback();
  await flush();
  assert.equal(errors.at(-1)?.message, 'Preview write failed');
  assert.equal(animationTimers.size, 0);
  waiting.resolve();
  await frame;
  assert.deepEqual([...animationTimers.keys()].map(id => id.at), [2000]);
  api.stop();
});

test('paused captions skip both holds and resume on the next movement tick independently', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, callbacks, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) {
      const width = options.captionLayout === 'compact' ? 120 : 72;
      const frame = { layout: options.captionLayout, at: clock, offset: scrollOffset(width, options.elapsedMs) };
      frames.push(frame);
      return String(frame.offset);
    },
    async scrollingTextWidths(title, artists, options) { return options.captionLayout === 'compact' ? [120] : [72]; }
  } });
  const long = key('nowplaying', 'long'), short = key('nowplaying', 'short');
  api.visible.set(long.id, { action: long, settings: {} });
  api.visible.set(short.id, { action: short, settings: { captionLayout: 'twoLines' } });
  client.data = { ...client.data, title: 'Scrolling caption', position: 10000, duration: 120000 };
  await api.refresh();
  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(1800), [], 'No callbacks in the first hold');
  assert.deepEqual(await advance(1900), [1900], 'Both captions move at 1900 ms');
  await advance(3000);
  const shorterHeld = frames.length;
  assert.equal((await advance(4800)).length, 18);
  assert.ok(frames.slice(shorterHeld).every(({ layout }) => layout === 'compact'));
  assert.deepEqual(await advance(4900), [4900]);
  assert.deepEqual(frames.slice(-2).map(frame => frame.layout), ['compact', 'twoLines']);

  await advance(6800);
  callbacks.onWillDisappear({ action: short });
  assert.deepEqual(await advance(8600), [], 'No callbacks in the remaining caption’s far-end hold');
  assert.deepEqual(await advance(8700), [8700], 'The longer caption resumes on the return leg');
  const expected = [];
  for (const [layout, width, end] of [['compact', 120, 8700], ['twoLines', 72, 6800]]) {
    let previous;
    for (let at = 0; at <= end; at += 100) {
      const offset = scrollOffset(width, at);
      if (offset !== previous) expected.push({ layout, at, offset });
      previous = offset;
    }
  }
  expected.sort((left, right) => left.at - right.at);
  assert.deepEqual(frames, expected, 'The deadlines produce the same visible frames as a 100 ms interval');
  callbacks.onWillDisappear({ action: long });
  assert.equal(animationTimers.size, 0);
  api.stop();
});

test('a preview with different caption settings schedules its own motion and stops when closed', async () => {
  let clock = 0;
  const { api, client, messages, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) {
      return options.showText ? String(scrollOffset(72, options.elapsedMs)) : 'fixed';
    },
    async scrollingTextWidths(title, artists, options) { return options.showText ? [72] : []; }
  } });
  const action = key();
  api.visible.set(action.id, { action, settings: { showText: false, showRemaining: false } });
  client.data.title = 'A scrolling preview';
  await api.refresh();
  assert.equal(animationTimers.size, 0);
  select(action);
  await api.inspectorRequest({ action, payload: { type: 'preview', settings: { showText: true, showRemaining: false } } });
  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(1800), []);
  assert.deepEqual(await advance(1900), [1900]);
  assert.deepEqual(messages.map(message => message.image), ['0', String(scrollOffset(72, 1900))]);
  assert.deepEqual(action.images, ['fixed']);
  select(undefined);
  assert.equal(animationTimers.size, 0);
  api.stop();
});

test('a held scrolling key keeps the clock of a stationary preview on the fast lane', async () => {
  let clock = 0;
  const { api, client, messages, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) {
      return options.showText ? String(scrollOffset(72, options.elapsedMs)) : String(Math.floor(options.positionMs / 1000));
    },
    async scrollingTextWidths(title, artists, options) { return options.showText ? [72] : []; }
  } });
  const action = key();
  api.visible.set(action.id, { action, settings: { showRemaining: false } });
  client.data = { ...client.data, title: 'A scrolling key', state: 'playing', position: 10950, duration: 120000 };
  await api.refresh();
  select(action);
  await api.inspectorRequest({ action, payload: {
    type: 'preview', settings: { showText: false, showElapsed: true, showRemaining: false }
  } });

  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(100), [100]);
  assert.deepEqual(await advance(1000), []);
  assert.deepEqual(await advance(1100), [1100]);
  assert.deepEqual(messages.map(message => message.image), ['10', '11', '12']);
  assert.deepEqual(action.images, ['0']);
  api.stop();
});

test('a failed initial opaque playback badge is retried on its fast lane', async () => {
  let clock = 0;
  const { api, client, errors, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return JSON.stringify([options.playbackFeedback, options.feedbackOpacity]); },
    async scrollingTextWidths() { return []; }
  } });
  const action = key();
  api.visible.set(action.id, { action, settings: { showText: false, showRemaining: false } });
  client.data = { ...client.data, title: 'Track', state: 'playing' };
  await api.refresh();
  await api.perform({ action }, ['play-pause']);
  const setImage = action.setImage.bind(action);
  action.setImage = async () => { throw new Error('Badge image write failed'); };
  client.data.state = 'paused';
  await api.refresh();
  action.setImage = setImage;
  assert.equal(errors.at(-1)?.message, 'Badge image write failed');

  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(100), [100]);
  assert.deepEqual(JSON.parse(action.images.at(-1)), ['paused', 1]);
  assert.deepEqual(await advance(800), []);
  api.stop();
});

test('a held caption still renders its playback clock and transient feedback', async () => {
  let clock = 0;
  const frames = [];
  const { api, client } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); },
    async scrollingTextWidths() { return [120]; }
  } });
  const action = key();
  api.visible.set(action.id, { action, settings: { showElapsed: true, showProgress: true } });
  client.data = { ...client.data, state: 'playing', title: 'Scrolling caption', duration: 120000, position: 10000 };
  await api.refresh();
  frames.length = 0;
  for (clock = 100; clock <= 1100; clock += 100) await api.animate();
  assert.equal(frames.length, 11, 'Visible progress can change before the whole-second clock labels');
  assert.equal(frames[0].positionMs, 10100);
  assert.equal(frames[0].progress, 10100 / 120000);
  assert.equal(frames[9].positionMs, 11000);
  assert.equal(frames[9].remainingMs, 109000);

  await api.perform({ action }, ['play-pause']);
  client.data.state = 'paused';
  await api.refresh();
  clock = 1300; await api.animate();
  assert.equal(frames.at(-1).elapsedMs, 1200, 'A fully opaque badge needs no extra frame during the hold');
  assert.equal(frames.at(-1).playbackFeedback, 'paused');
  api.stop();
});

test('a held caption advances clock labels at the next tick after a fractional playback second', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); },
    async scrollingTextWidths() { return [120]; }
  } });
  const action = key();
  api.visible.set(action.id, { action, settings: { showElapsed: true } });
  client.data = { ...client.data, state: 'playing', title: 'Scrolling caption', duration: 120000, position: 10850 };
  await api.refresh();
  frames.length = 0;
  const advance = stop => runAnimationTimers(animationTimers, stop, at => { clock = at; });
  assert.deepEqual(await advance(100), []);
  assert.equal(frames.length, 0, 'Subsecond movement alone does not redraw unchanged labels');
  assert.deepEqual(await advance(200), [200]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].positionMs, 11050);
  assert.equal(frames[0].remainingMs, 108950);
  api.stop();
});

test('a scrolling key does not make a timer-only key render ten times per second', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options.showText); return JSON.stringify(options); } } });
  const scroll = key('nowplaying', 'scroll'), timer = key('nowplaying', 'timer');
  api.visible.set(scroll.id, { action: scroll, settings: { showRemaining: false } });
  api.visible.set(timer.id, { action: timer, settings: { showText: false } });
  client.data = { ...client.data, state: 'playing', title: 'An exceptionally long song title', duration: 120000, position: 0 };
  await api.refresh(); frames.length = 0;
  assert.deepEqual([...animationTimers.keys()].map(timer => timer.delay), [1000]);
  const reads = client.reads;
  for (clock = 1900; clock <= 2800; clock += 100) await api.animate();
  assert.equal(frames.filter(showText => showText).length, 10);
  assert.equal(frames.filter(showText => !showText).length, 1);
  assert.equal(client.reads, reads);
  api.stop();
});

test('unknown, finished and stale countdowns do not keep an animation loop alive', async () => {
  let clock = 0;
  const frames = [];
  const { api, client, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options); return JSON.stringify(options); } } });
  const action = key(); api.visible.set(action.id, { action, settings: { showText: false } });
  const periods = () => [...animationTimers.keys()].map(timer => timer.delay);
  for (const data of [{ state: 'playing', duration: 0, position: 0 }, { state: 'stopped', duration: 1000, position: 0 }, { state: 'playing', duration: 1000, position: 1000 }]) {
    client.data = { ...client.data, ...data }; await api.refresh(); assert.deepEqual(periods(), []);
  }
  client.data = { ...client.data, state: 'playing', duration: 1000, position: 0 }; await api.refresh(); assert.deepEqual(periods(), [1000]);
  clock = 1000; await api.animate(); assert.deepEqual(periods(), []); assert.equal(frames.at(-1).remainingMs, 0);
  client.data.duration = 120000; await api.refresh(); assert.deepEqual(periods(), [1000]);
  clock = 6000; await api.animate(); assert.deepEqual(periods(), []);
  await api.refresh(); assert.deepEqual(periods(), [1000]);
  client.snapshotError = new Error('offline'); await api.refresh(); assert.deepEqual(periods(), []);
  api.stop();
});

test('a delayed snapshot lets countdowns render their final clamped value before going idle', async () => {
  for (const [duration, expected] of [[4500, 0], [5000, 0], [120000, 115000]]) {
    let clock = 0;
    const frames = [], waiting = deferred();
    const { api, client, animationTimers } = await runtime({ now: () => clock, artworkRenderer: { async render(image, title, artists, options) { frames.push(options.remainingMs); return String(options.remainingMs); } } });
    const action = key(); api.visible.set(action.id, { action, settings: { showText: false } });
    client.data = { ...client.data, state: 'playing', duration, position: 0 };
    await api.refresh();
    clock = 1000; await api.animate();
    client.snapshot = () => waiting.promise;
    clock = 1500; const polling = api.refresh();
    for (clock = 2000; clock <= 5000; clock += 1000) await api.animate();
    assert.equal(frames.at(-1), expected, `Countdown with ${duration} ms remaining must render its final value`);
    assert.equal(animationTimers.size, 0);
    const count = frames.length;
    clock = 7000; await api.animate(); assert.equal(frames.length, count);
    waiting.resolve({ ...client.data, state: 'paused' }); await polling;
    api.stop();
  }
});

test('playback feedback temporarily accelerates a stationary artwork key', async () => {
  let clock = 0;
  const { api, client, timeouts, animationTimers } = await runtime({ now: () => clock });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  const periods = () => [...animationTimers.keys()].map(timer => timer.delay);
  client.data = { ...client.data, title: 'Hi', state: 'paused', duration: 120000, position: 0 };
  await api.refresh(); assert.deepEqual(periods(), []);
  await api.perform({ action }, ['play-pause']); client.data.state = 'playing'; await api.refresh();
  assert.deepEqual(periods(), [900]);
  const [expiryId, expiry] = [...timeouts].find(([id]) => id.delay === 1000);
  clock = 1000; timeouts.delete(expiryId); expiry(); await flush();
  assert.deepEqual(periods(), [1000]);
  client.data.state = 'paused'; await api.refresh(); assert.deepEqual(periods(), []);
  api.stop();
});

test('delayed text measurement cannot restart animation after a key disappears', async () => {
  const waiting = deferred();
  const { api, callbacks, client, animationTimers } = await runtime({ artworkRenderer: { async render() { return 'cover'; }, scrollingTextWidths: () => waiting.promise } });
  const action = key(); api.visible.set(action.id, { action, settings: {} }); client.data.title = 'Long title';
  const pending = api.refresh(); await flush(); callbacks.onWillDisappear({ action });
  waiting.resolve([120]); await pending;
  assert.equal(animationTimers.size, 0);
  assert.equal(action.images.length, 0);
  api.stop();
});

test('current artwork supersedes old requests immediately and stop cancels remaining work', async () => {
  const requests = [], canceled = [];
  const { api, client, callbacks } = await runtime({ artwork: {
    cancelExcept(url) { canceled.push(url); },
    get(url) { const gate = deferred(); requests.push({ url, ...gate }); return gate.promise; }
  } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  for (let i = 0; i < 6; i++) {
    client.data.artUrl = 'https://i.scdn.co/' + i;
    await api.refresh(); await flush();
  }
  assert.equal(requests.length, 6, 'Old requests must not occupy the four-request limit');
  assert.equal(api.artworkRequests.size, 1);
  requests[0].resolve('old-cover'); await flush();
  assert.equal(api.artworkRequests.size, 1);
  assert.ok(!action.images.includes('old-cover'));
  callbacks.onWillDisappear({ action });
  assert.equal(canceled.at(-1), undefined);
  assert.equal(api.artworkRequests.size, 0);
  api.stop(); assert.equal(canceled.at(-1), undefined);
  for (const request of requests) request.resolve();
  await flush();
});

test('an obsolete A cover cannot overwrite a newer A request after an A-B-A track change', async () => {
  const requests = [];
  const { api, client } = await runtime({ artwork: {
    cancelExcept() {},
    get(url) { const gate = deferred(); requests.push({ url, ...gate }); return gate.promise; }
  } });
  const action = key(); api.visible.set(action.id, { action, settings: {} });
  for (const name of ['A', 'B', 'A']) {
    client.data.artUrl = 'https://i.scdn.co/' + name;
    await api.refresh(); await flush();
  }
  requests[0].resolve('obsolete-A'); await flush();
  assert.equal(api.artworkRequests.size, 1);
  assert.ok(!action.images.some(image => image.includes('obsolete-A')));
  requests[2].resolve('new-A'); await flush();
  assert.ok(action.images.at(-1).includes('new-A'));
  requests[1].resolve(); await flush(); api.stop();
});

test('offline ordinary keys labeled Open Spotifast launch before command validation', async () => {
  for (const id of ['nowplaying', 'playpause', 'next', 'previous', 'volumeup', 'volumedown', 'mute', 'shuffle', 'repeat', 'like', 'playlist', 'open']) {
    const { api, client, callbacks } = await runtime();
    client.snapshotError = new Error('Spotifast is not running');
    const action = key(id), settings = id === 'playlist' ? { uri: 'not a valid link' } : {};
    callbacks.onWillAppear({ action, payload: { settings } });
    await flush();
    assert.equal(action.titles.at(-1), 'Ouvrir\nSpotifast', id);
    callbacks.onKeyDown({ action, payload: { settings, isInMultiAction: false } });
    await flush();
    assert.equal(client.opened, true, id + ' must launch the app');
    assert.deepEqual(client.calls, [], id + ' must not send a playback command');
    assert.equal(action.alerts, 0, id);
    api.stop();
  }
});

test('online ordinary keys retain playback commands and playlist validation', async () => {
  const { api, client, callbacks } = await runtime();
  for (const [id, expected] of [['nowplaying', ['play-pause']], ['playpause', ['play-pause']], ['next', ['next']]]) {
    const action = key(id);
    callbacks.onWillAppear({ action, payload: { settings: {} } }); await flush();
    callbacks.onKeyDown({ action, payload: { settings: {}, isInMultiAction: false } }); await flush();
    assert.deepEqual(client.calls.at(-1), expected);
  }
  const action = key('playlist');
  callbacks.onKeyDown({ action, payload: { settings: { uri: 'invalid' }, isInMultiAction: false } }); await flush();
  assert.equal(action.alerts, 1);
  assert.equal(client.calls.length, 3);
  assert.equal(client.opened, undefined);
  api.stop();
});

test('offline Multi Actions preserve explicit playback and validation instead of launching', async () => {
  const { api, client, callbacks } = await runtime();
  client.snapshotError = new Error('offline');
  const action = key('nowplaying');
  callbacks.onWillAppear({ action, payload: { settings: {} } }); await flush();
  for (const desired of [1, 0]) {
    callbacks.onKeyDown({ action, payload: { settings: {}, isInMultiAction: true, userDesiredState: desired } }); await flush();
  }
  assert.deepEqual(client.calls, [['play'], ['pause']]);
  const playlist = key('playlist');
  callbacks.onKeyDown({ action: playlist, payload: { settings: { uri: 'invalid' }, isInMultiAction: true } }); await flush();
  assert.equal(playlist.alerts, 1);
  assert.equal(client.opened, undefined);
  api.stop();
});

test('offline dial rotation retains volume commands without launching', async () => {
  const { api, client, callbacks } = await runtime();
  client.snapshotError = new Error('offline');
  const action = key('volume');
  callbacks.onDialRotate({ action, payload: { settings: { step: 5 }, ticks: 2 } }); await flush();
  assert.deepEqual(client.calls, [['volume-up', '10']]);
  assert.equal(client.opened, undefined);
  api.stop();
});

test('Multimedia dial rotates clockwise to next and counter-clockwise to previous, preserving every tick', async () => {
  const { api, client, callbacks } = await runtime();
  const action = dial('multimedia');
  callbacks.onDialRotate({ action, payload: { settings: {}, ticks: 2 } });
  callbacks.onDialRotate({ action, payload: { settings: {}, ticks: -2 } });
  await flush();
  assert.deepEqual(client.calls, [['next'], ['next'], ['previous'], ['previous']]);
  api.stop();
});

test('Multimedia dial push and touch-strip icons control their matching playback actions', async () => {
  const { api, client, callbacks } = await runtime();
  const action = dial('multimedia');
  callbacks.onDialDown({ action, payload: {} });
  for (const [tapPos, command] of [
    [[46, 67], ['shuffle']], [[75, 67], ['previous']], [[108, 67], ['play-pause']], [[137, 67], ['next']]
  ]) callbacks.onTouchTap({ action, payload: { tapPos } });
  await flush();
  assert.deepEqual(client.calls, [['play-pause'], ...[
    ['shuffle'], ['previous'], ['play-pause'], ['next']
  ]]);
  api.stop();
});

test('Multimedia encoder renders the current track, timing, controls and progress feedback', async () => {
  const { api, client } = await runtime();
  client.data = { ...client.data, state: 'playing', title: 'Waves', artists: 'Dean Lewis', position: 65_000, duration: 240_000, shuffle: true, artUrl: '' };
  const action = dial('multimedia');
  api.visible.set(action.id, { action, settings: {} });
  await api.refresh();
  const feedback = action.feedback.at(-1);
  assert.equal(feedback.track, 'Waves');
  assert.equal(feedback.artist, 'Dean Lewis');
  assert.equal(feedback.elapsed, '1:05');
  assert.equal(feedback.duration, '4:00');
  assert.equal(feedback.progress, 27);
  assert.equal(feedback.shuffle, 'imgs/shuffle-active.png');
  assert.equal(feedback.playback, 'imgs/pause-active.png');
  assert.equal(action.feedback.at(-1).artwork, 'imgs/music.png');
  api.stop();
});

test('Multimedia updates only changed artwork, restores missing artwork and reinitializes a visible dial after wake', async () => {
  const { api, client, callbacks } = await runtime({ artwork: { async get(url) { return url.split('/').at(-1); } } });
  const action = dial();
  const appear = action => callbacks.onWillAppear({ action, payload: { settings: {} } });
  Object.assign(client.data, { title: 'Track A', artists: 'Artist', artUrl: 'https://i.scdn.co/cover-a' });
  appear(action);
  await flush();
  const full = action.feedback[0];
  assert.deepEqual(action.feedback, [full, { artwork: 'cover-a' }]);
  assert.equal(full.artwork, 'imgs/music.png');
  assert.equal(full.track, 'Track A');

  Object.assign(client.data, { title: 'Track B', artUrl: 'https://i.scdn.co/cover-b' });
  await api.refresh();
  await flush();
  assert.deepEqual(action.feedback.slice(2), [{ artwork: 'imgs/music.png', track: 'Track B' }, { artwork: 'cover-b' }]);
  client.data.artUrl = '';
  await api.refresh();
  assert.deepEqual(action.feedback.at(-1), { artwork: 'imgs/music.png' });
  await api.refresh();
  assert.equal(action.feedback.length, 5);

  client.snapshotError = new Error('offline');
  await api.refresh();
  assert.deepEqual(Object.keys(action.feedback.at(-1)), ['track', 'artist']);
  client.snapshotError = undefined;
  await api.refresh();
  assert.deepEqual(action.feedback.at(-1), { track: 'Track B', artist: 'Artist' });
  callbacks.wake();
  await flush();
  assert.deepEqual(action.feedback.at(-1), { ...full, track: 'Track B' });

  callbacks.onWillDisappear({ action });
  const replacement = dial();
  appear(replacement);
  await flush();
  assert.deepEqual(replacement.feedback, [{ ...full, track: 'Track B' }]);
  api.stop();
});

test('Volume dial retries a failed partial update from its last successful feedback', async () => {
  const { api, client, errors } = await runtime();
  const action = dial('volume');
  api.visible.set(action.id, { action, settings: {} });
  client.data.title = 'Fixed track';
  await api.refresh();
  assert.deepEqual(action.feedback, [{ title: 'Fixed track', value: '50%', indicator: 50, icon: 'imgs/volumeup.png' }]);

  const failed = new Error('feedback failed');
  const send = action.setFeedback;
  action.setFeedback = async () => { throw failed; };
  client.data.volume = 60;
  await api.refresh();
  assert.deepEqual(errors, [failed]);
  action.setFeedback = send;
  await api.refresh();
  assert.deepEqual(action.feedback[1], { value: '60%', indicator: 60 });
  await api.refresh();
  assert.equal(action.feedback.length, 2);
  api.stop();
});

test('overlapping dial renders restore the last requested values after an older write completes', async () => {
  const { api, client } = await runtime();
  const action = dial();
  const entry = { action, settings: {} };
  api.visible.set(action.id, entry);
  const url = client.data.artUrl = 'https://i.scdn.co/cover';
  await api.refresh();
  await api.render(entry, 'original', url);

  const writing = deferred(), finish = deferred();
  const send = action.setFeedback;
  action.setFeedback = async function (changes) {
    if (changes.artwork === 'older') { writing.resolve(); await finish.promise; }
    await send.call(this, changes);
  };
  const older = api.render(entry, 'older', url);
  await writing.promise;
  const intermediate = api.render(entry, 'superseded', url);
  const latest = api.render(entry, 'original', url);
  assert.equal(action.feedback.length, 2);
  finish.resolve();
  await Promise.all([older, intermediate, latest]);
  assert.deepEqual(action.feedback.slice(2), [{ artwork: 'older' }, { artwork: 'original' }]);
  await api.refresh();
  assert.equal(action.feedback.length, 4);
  api.stop();
});

test('a write from before a configuration reset cannot become the dial feedback baseline', async () => {
  const { api, client } = await runtime();
  const action = dial('volume');
  const entry = { action, settings: {} };
  api.visible.set(action.id, entry);
  client.data.title = 'Fixed track';

  const writing = deferred(), finish = deferred();
  const send = action.setFeedback;
  action.setFeedback = async function (changes) {
    if (!this.feedback.length) { writing.resolve(); await finish.promise; }
    await send.call(this, changes);
  };
  const older = api.refresh();
  await writing.promise;
  api.configure({ language: 'en' });
  const newer = api.render(entry);
  finish.resolve();
  await Promise.all([older, newer]);
  const full = { title: 'Fixed track', value: '50%', indicator: 50, icon: 'imgs/volumeup.png' };
  assert.deepEqual(action.feedback, [full, full]);
  api.stop();
});

test('dial rotation keeps volume as the default for existing settings', async () => {
  const { api, client, callbacks } = await runtime();
  callbacks.onDialRotate({ action: key('volume'), payload: { settings: {}, ticks: -2 } }); await flush();
  assert.deepEqual(client.calls, [['volume-down', '10']]);
  api.stop();
});

test('offline key launch failures alert and report the localized cause', async () => {
  const { api, client, callbacks, messages, select } = await runtime();
  client.snapshotError = new Error('offline');
  client.openError = new LocalizedError('executableMissing');
  const action = key('nowplaying'); select(action);
  callbacks.onWillAppear({ action, payload: { settings: {} } }); await flush();
  callbacks.onKeyDown({ action, payload: { settings: {}, isInMultiAction: false } }); await flush();
  assert.equal(client.opened, true);
  assert.deepEqual(client.calls, []);
  assert.equal(action.alerts, 1);
  assert.equal(messages.at(-1).messageKey, 'executableMissing');
  api.stop();
});

test('absolute volume key forwards the configured value and Multi Action FIFO intent', async () => {
  const { api, client, callbacks } = await runtime(); const action = key('setvolume');
  api.visible.set(action.id, { action, settings: { volumePercent: 25 } }); await api.refresh();
  assert.equal(action.titles.at(-1), '25%');
  const sent = []; client.run = async (args, options) => sent.push({ args, options });
  callbacks.onKeyDown({ action, payload: { settings: { volumePercent: 25 }, isInMultiAction: true, userDesiredState: 0 } }); await flush();
  assert.deepEqual(sent, [{ args: ['volume', '25'], options: { ordered: true } }]); api.stop();
});

test('seek uses guarded client execution and invalidates an in-flight request after profile disappearance', async () => {
  let clock = 0; const { api, client, callbacks } = await runtime({ now: () => clock }); const action = key('seekforward');
  client.data = { ...client.data, title: 'Track', position: 1000, duration: 100000 };
  api.visible.set(action.id, { action, settings: {} }); await api.refresh();
  let guarded; client.seek = async (args, options) => { guarded = { args, options }; };
  clock = 200; callbacks.onKeyDown({ action, payload: { settings: {} } }); await flush();
  assert.deepEqual(guarded.args, ['seek', '10']); assert.equal(guarded.options.ageMs, 200); assert.equal(guarded.options.valid(), true);
  assert.equal(client.calls.length, 0);
  callbacks.onWillDisappear({ action }); assert.equal(guarded.options.valid(), false); api.stop();
});

test('local diagnostics are redacted and never poll or launch the player', async () => {
  const { api, client, sdk, messages, select } = await runtime();
  const action = key('playlist'); select(action);
  sdk.info.plugin = { version: '0.2.7.0' }; sdk.info.application.version = '7.1.0';
  client.executable = async () => 'C:\\Users\\PrivatePerson\\Spotifast\\spotifast.exe';
  client.run = async args => { client.calls.push(args); return 'spotifast 0.13.3\n'; };
  await api.inspectorRequest({ action, payload: { type: 'diagnostics', requestId: 'local-diagnostic' } });
  assert.equal(client.reads, 0); assert.equal(client.opened, undefined);
  assert.deepEqual(client.calls, [['--version']]);
  const report = messages.at(-1).report;
  assert.equal(report.pluginVersion, '0.2.7.0'); assert.equal(report.upstreamVersion, '0.13.3');
  assert.equal(report.detection.found, true); assert.equal(report.detection.pathMode, 'automatic');
  assert.equal(messages.at(-1).requestId, 'local-diagnostic');
  assert.doesNotMatch(JSON.stringify(report), /PrivatePerson|spotifast\.exe|C:\\/);
  api.stop();
});

test('diagnostics retain useful error categories without raw logs or playback identifiers', async () => {
  const { api, client, callbacks, messages, select } = await runtime();
  const action = key(); select(action);
  client.data = { ...client.data, title: 'PrivateTrack', artists: 'PrivateArtist', device: 'secret-device-id' };
  callbacks.onWillAppear({ action, payload: {} }); await flush();
  client.snapshotError = Object.assign(new Error('Bearer private-token C:\\Users\\PrivatePerson'), { killed: true });
  await api.refresh();
  await api.inspectorRequest({ action, payload: { type: 'diagnostics', requestId: 'error-diagnostic' } });
  const report = messages.at(-1).report;
  assert.ok(report.lastSuccess); assert.equal(report.recentErrors.at(-1).category, 'timeout');
  assert.doesNotMatch(JSON.stringify(report), /Private|private-token|secret-device-id|Bearer/);
  api.stop();
});

test('diagnostic replies respect selection changes and do not supersede status requests', async () => {
  const { api, client, messages, select } = await runtime();
  const action = key('playlist'), other = key('playlist', 'other'); select(action);
  const snapshot = deferred(), version = deferred();
  client.snapshot = () => snapshot.promise;
  client.executable = async () => '/private/spotifast.exe';
  client.run = () => version.promise;
  const status = api.inspectorRequest({ action, payload: { type: 'status', requestId: 'status' } });
  const diagnostic = api.inspectorRequest({ action, payload: { type: 'diagnostics', requestId: 'diagnostic' } });
  snapshot.resolve(client.data); await status;
  assert.equal(messages.at(-1).requestId, 'status');
  select(other); version.resolve('spotifast 0.13.3'); await diagnostic;
  assert.equal(messages.length, 1, 'An old diagnostic cannot appear in another key’s settings');
  api.stop();
});

test('shortcut names update only their own key without CLI calls and preserve offline launch labels', async () => {
  const { api, client, callbacks } = await runtime();
  const action = key('playlist'), other = key('playlist', 'other');
  callbacks.onWillAppear({ action, payload: { settings: { uri: 'spotify:track:ABC123' } } });
  callbacks.onWillAppear({ action: other, payload: { settings: { displayName: 'Other' } } }); await api.refresh();
  assert.equal(action.titles.at(-1), ''); assert.equal(other.titles.at(-1), 'Other');
  const reads = client.reads;
  callbacks.settings({ action, payload: { settings: { displayName: ' Focus 🎶 ', uri: 'spotify:track:ABC123', old: true } } }); await flush();
  assert.equal(action.titles.at(-1), 'Focus 🎶'); assert.equal(other.titles.at(-1), 'Other'); assert.equal(client.reads, reads);
  assert.equal(api.visible.get(action.id).settings.old, true);
  client.snapshotError = new Error('offline'); await api.refresh();
  assert.equal(action.titles.at(-1), 'Ouvrir\nSpotifast');
  api.stop();
});

test('artwork preview uses cached state and settings immediately without CLI calls or mutations', async () => {
  let clock = 0;
  const { api, client, callbacks, messages, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return JSON.stringify({ title, ...options }); }, scrollingTextWidths: async () => []
  } });
  const action = key(); client.data = { ...client.data, title: 'Track', state: 'paused', duration: 100000, position: 20000 };
  callbacks.onWillAppear({ action, payload: { settings: { showText: false, showRemaining: false, privateField: 'keep' } } }); await api.refresh(); select(action);
  const reads = client.reads, writes = action.images.length;
  await api.inspectorRequest({ action, payload: { type: 'preview', requestId: 'live-preview', settings: { showElapsed: true, showProgress: true, showText: false, showRemaining: false, unknown: 'discard' } } });
  const options = JSON.parse(messages.at(-1).image);
  assert.equal(options.positionMs, 20000); assert.equal(options.progress, 0.2); assert.equal(options.remainingMs, undefined);
  assert.equal(options.unknown, undefined); assert.equal(client.reads, reads); assert.equal(client.calls.length, 0);
  assert.equal(action.images.length, writes); assert.equal(api.visible.get(action.id).settings.privateField, 'keep');
  assert.equal(api.visible.get(action.id).settings.showElapsed, undefined); assert.equal(animationTimers.size, 0);
  clock = 4000; await api.animate(); assert.equal(messages.length, 1, 'A paused preview creates no independent animation loop'); api.stop();
});

test('elapsed and progress hot changes share the existing timer and preview follows pause, seek and track changes', async () => {
  let clock = 0;
  const { api, client, callbacks, messages, select, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
    async render(image, title, artists, options) { return JSON.stringify({ title, ...options }); }, scrollingTextWidths: async () => []
  } });
  const action = key(), settings = { showText: false, showRemaining: false, showElapsed: true, showProgress: true };
  client.data = { ...client.data, title: 'First', state: 'playing', duration: 100000, position: 20000 };
  callbacks.onWillAppear({ action, payload: { settings: { showText: false, showRemaining: false } } }); await api.refresh(); select(action);
  assert.equal(animationTimers.size, 0);
  const reads = client.reads;
  callbacks.settings({ action, payload: { settings } }); await flush();
  await api.inspectorRequest({ action, payload: { type: 'preview', requestId: 'preview', settings } });
  assert.equal(client.reads, reads); assert.deepEqual([...animationTimers.keys()].map(timer => timer.delay), [1000]);
  clock = 1000; await api.animate();
  assert.equal(JSON.parse(action.images.at(-1)).positionMs, 21000); assert.equal(JSON.parse(messages.at(-1).image).progress, 0.21);
  client.data = { ...client.data, state: 'paused', position: 60000 }; await api.refresh();
  assert.equal(JSON.parse(messages.at(-1).image).positionMs, 60000); assert.equal(animationTimers.size, 0);
  clock = 5000; await api.animate(); assert.equal(JSON.parse(messages.at(-1).image).positionMs, 60000);
  client.data = { ...client.data, state: 'playing', position: 5000 }; await api.refresh();
  assert.equal(JSON.parse(messages.at(-1).image).progress, 0.05, 'Seeking backward replaces interpolated progress');
  client.data = { ...client.data, title: 'Second', position: 0, duration: 200000 }; await api.refresh();
  const next = JSON.parse(messages.at(-1).image); assert.equal(next.title, 'Second'); assert.equal(next.positionMs, 0); assert.equal(next.progress, 0);
  client.snapshotError = new Error('offline'); await api.refresh();
  assert.equal(messages.at(-1).online, false); assert.equal(messages.at(-1).image, undefined); assert.equal(animationTimers.size, 0);
  client.snapshotError = undefined; await api.refresh(); assert.equal(messages.at(-1).online, true);
  assert.equal(client.calls.length, 0); api.stop();
});

test('progress-only and elapsed-only displays render their final stale value then stop animating', async () => {
  for (const setting of ['showProgress', 'showElapsed']) {
    let clock = 0;
    const { api, client, callbacks, animationTimers } = await runtime({ now: () => clock, artworkRenderer: {
      async render(image, title, artists, options) { return JSON.stringify(options); }, scrollingTextWidths: async () => []
    } });
    const action = key(); client.data = { ...client.data, title: 'Track', state: 'playing', position: 20000, duration: 100000 };
    callbacks.onWillAppear({ action, payload: { settings: { showText: false, showRemaining: false, [setting]: true } } }); await api.refresh();
    clock = 6000; await api.animate();
    const image = JSON.parse(action.images.at(-1));
    assert.equal(image[setting === 'showElapsed' ? 'positionMs' : 'progress'], setting === 'showElapsed' ? 25000 : 0.25);
    assert.equal(animationTimers.size, 0); const frames = action.images.length;
    clock = 9000; await api.animate(); assert.equal(action.images.length, frames); api.stop();
  }
});

test('unknown duration and stopped playback never invent progress or keep a progress loop alive', async () => {
  const { api, client, callbacks, animationTimers, messages, select } = await runtime({ artworkRenderer: {
    async render(image, title, artists, options) { return JSON.stringify(options); }, scrollingTextWidths: async () => []
  } });
  const action = key(), settings = { showText: false, showRemaining: true, showProgress: true };
  client.data = { ...client.data, title: 'Track', state: 'playing', position: 10000, duration: 0 };
  callbacks.onWillAppear({ action, payload: { settings } }); await api.refresh(); select(action);
  await api.inspectorRequest({ action, payload: { type: 'preview', requestId: 'preview', settings } });
  assert.equal(JSON.parse(messages.at(-1).image).progress, undefined); assert.equal(animationTimers.size, 0);
  client.data = { ...client.data, state: 'stopped', title: '', duration: 100000 }; await api.refresh();
  assert.equal(messages.at(-1).messageKey, 'previewNoPlayback'); assert.equal(JSON.parse(messages.at(-1).image).remainingMs, undefined); assert.equal(animationTimers.size, 0);
  api.stop();
});

test('slow previews cannot overwrite newer settings, another selection or a newer track', async () => {
  const waiting = deferred(); let block = false;
  const { api, client, callbacks, messages, select } = await runtime({ artworkRenderer: {
    async render(image, title, artists, options) { if (block && options.showElapsed) await waiting.promise; return JSON.stringify({ title, ...options }); }, scrollingTextWidths: async () => []
  } });
  const action = key(); client.data.title = 'First'; callbacks.onWillAppear({ action, payload: {} }); await api.refresh(); select(action);
  block = true;
  const old = api.inspectorRequest({ action, payload: { type: 'preview', requestId: 'old', settings: { showElapsed: true } } });
  await flush();
  await api.inspectorRequest({ action, payload: { type: 'preview', requestId: 'new', settings: { showElapsed: false } } });
  assert.equal(messages.at(-1).requestId, 'new');
  waiting.resolve(); await old; assert.equal(messages.length, 1);
  select(key('nowplaying', 'other')); client.data.title = 'Second'; await api.refresh();
  assert.equal(messages.length, 1, 'A previous preview never follows a different selected action'); api.stop();
});

test('an unavailable upstream version never misreports an existing executable as missing', async () => {
  const { api, client, messages, select } = await runtime(); const action = key(); select(action);
  client.executable = async () => '/private/spotifast.exe';
  client.run = async () => { throw Object.assign(new Error('version timeout'), { killed: true }); };
  await api.inspectorRequest({ action, payload: { type: 'diagnostics', requestId: 'version-unavailable' } });
  assert.equal(messages.at(-1).report.detection.found, true);
  assert.equal(messages.at(-1).report.upstreamVersion, 'unavailable');
  assert.notEqual(messages.at(-1).report.status.category, 'executable-missing'); api.stop();
});

test('active device display only follows reported state and transfer never runs on render or settings edits', async () => {
  const { api, client, callbacks } = await runtime(); const action = key('device');
  const entry = { action, settings: { deviceId: 'speaker' } }; api.visible.set(action.id, entry);
  client.data.device = 'Phone'; let transfers = 0, selection;
  client.transfer = async (id, options) => { transfers++; selection = { id, options }; };
  await api.refresh(); assert.equal(action.titles.at(-1), 'Phone'); assert.equal(transfers, 0);
  callbacks.onKeyDown({ action, payload: { settings: { deviceId: 'speaker' } } }); await flush();
  assert.equal(transfers, 1); assert.equal(selection.id, 'speaker'); assert.equal(action.titles.at(-1), 'Phone');
  client.data.device = 'Kitchen'; await api.refresh(); assert.equal(action.titles.at(-1), 'Kitchen');
  assert.equal(selection.options.valid(), true);
  callbacks.settings({ action, payload: { settings: { deviceId: 'new' } } }); assert.equal(selection.options.valid(), false); assert.equal(transfers, 1);
  api.stop();
});

test('device list requests have their own inspector lane and stale sessions never receive an inventory', async () => {
  const { api, client, select, messages } = await runtime(); const action = key('device'); select(action);
  const waiting = deferred(); client.devices = async ({ valid }) => { client.validDevices = valid; return waiting.promise; };
  const listing = api.inspectorRequest({ action, payload: { type: 'devices', requestId: 'list' } }); await flush();
  await api.inspectorRequest({ action, payload: { type: 'status', requestId: 'status' } });
  assert.equal(client.validDevices(), true);
  waiting.resolve([{ id: 'a', name: 'Phone', kind: 'Smartphone', active: true }]); await listing;
  assert.deepEqual(messages.map(message => message.requestId), ['status', 'list']);
  const old = deferred(); client.devices = async () => old.promise;
  const pending = api.inspectorRequest({ action, payload: { type: 'devices', requestId: 'old' } }); await flush();
  select(undefined); select(action); old.resolve([]); await pending;
  assert.equal(messages.some(message => message.requestId === 'old'), false); api.stop();
});

test('device list failures are localized without suggesting a fallback transfer', async () => {
  const { api, client, select, messages } = await runtime(); const action = key('device'); select(action);
  client.devices = async () => { throw new LocalizedError('devicesInvalid'); };
  await api.inspectorRequest({ action, payload: { type: 'devices', requestId: 'bad-list' } });
  assert.equal(messages.at(-1).type, 'devices'); assert.equal(messages.at(-1).messageKey, 'devicesInvalid'); assert.equal(messages.at(-1).failed, true);
  assert.deepEqual(client.calls, []); api.stop();
});

test('superseded inspector refreshes skip their second inventory read and cannot publish an inventory', async () => {
  for (const supersede of ['reopen', 'configure', 'wake', 'overlap']) {
    const waits = [], reads = [];
    const player = new Spotifast({
      sleep: async ms => {
        assert.equal(ms, 500);
        const wait = deferred();
        waits.push(wait);
        await wait.promise;
      },
      executeFile: async (_exe, args) => {
        reads.push(args);
        return { stdout: '[]' };
      }
    });
    player.executable = async () => 'C:/Spotifast/spotifast.exe';
    const { api, callbacks, select, messages } = await runtime({ client: player });
    const action = key('device');
    select(action);
    const request = requestId => api.inspectorRequest({ action, payload: { type: 'devices', requestId } });
    const old = request('old');
    await flush();
    assert.equal(waits.length, 1, supersede);

    let latest;
    if (supersede === 'reopen') {
      select(undefined);
      select(action);
    } else if (supersede === 'configure') callbacks.global({ settings: { language: 'en' } });
    else if (supersede === 'wake') callbacks.wake();
    else {
      latest = request('latest');
      await flush();
      assert.equal(waits.length, 2);
    }
    waits[0].resolve();
    await old;
    assert.equal(reads.length, latest ? 2 : 1, supersede);
    if (supersede === 'configure' || supersede === 'wake') {
      assert.deepEqual(messages, [{ target: action.id, type: 'devices', requestId: 'old', failed: true, messageKey: 'deviceStale', devices: [] }], supersede);
    } else assert.deepEqual(messages, [], supersede);
    if (latest) {
      waits[1].resolve();
      await latest;
      assert.equal(reads.length, 3);
      assert.deepEqual(messages.map(({ requestId, messageKey }) => [requestId, messageKey]), [['latest', 'devicesEmpty']]);
    }
    api.stop();
  }
});

test('completed device results become an inventory-free cancellation after reconfiguration', async () => {
  const { api, client, select, messages } = await runtime();
  const action = key('device');
  select(action);
  const waiting = deferred();
  client.devices = () => waiting.promise;
  const listing = api.inspectorRequest({ action, payload: { type: 'devices', requestId: 'old' } });
  await flush();
  api.configure({ exePath: 'D:/Spotifast/spotifast.exe' });
  waiting.resolve([{ id: 'stale', name: 'Old device', kind: 'Speaker', active: false }]);
  await listing;
  assert.deepEqual(messages, [{ target: action.id, type: 'devices', requestId: 'old', failed: true, messageKey: 'deviceStale', devices: [] }]);
  api.stop();
});

test('a device key press cannot transfer an old target after settings change before its first await resumes', async () => {
  const { api, client, callbacks } = await runtime(); const action = key('device');
  api.visible.set(action.id, { action, settings: { deviceId: 'old-device' } }); await api.refresh();
  const transfers = []; client.transfer = async (id, options) => { if (options.valid()) transfers.push(id); };
  callbacks.onKeyDown({ action, payload: { settings: { deviceId: 'old-device' } } });
  callbacks.settings({ action, payload: { settings: { deviceId: 'new-device' } } });
  await flush(); assert.deepEqual(transfers, []); assert.equal(action.alerts, 1); api.stop();
});

test('a device key press cannot survive disappearance, replacement or reconfiguration before its first await resumes', async () => {
  for (const change of ['disappear', 'replace', 'configure']) {
    const { api, client, callbacks } = await runtime(); const action = key('device');
    api.visible.set(action.id, { action, settings: { deviceId: 'target' } }); await api.refresh();
    const transfers = []; client.transfer = async (id, options) => { if (options.valid()) transfers.push(id); };
    callbacks.onKeyDown({ action, payload: { settings: { deviceId: 'target' } } });
    if (change === 'disappear') callbacks.onWillDisappear({ action });
    if (change === 'replace') api.visible.set(action.id, { action, settings: { deviceId: 'target' } });
    if (change === 'configure') api.configure({ exePath: 'D:/New/spotifast.exe' });
    await flush(); assert.deepEqual(transfers, [], change); assert.equal(action.alerts, 1, change); api.stop();
  }
});

test('a seek press retains the track observed before its first await across a resolving refresh', async () => {
  const { api, client, callbacks } = await runtime(); const action = key('seekforward');
  api.visible.set(action.id, { action, settings: {} });
  client.data = { ...client.data, title: 'Old track', position: 1000, duration: 100000 }; await api.refresh();
  const seeks = []; client.seek = async (args, options) => { if (options.valid()) seeks.push(options.snapshot.title); };
  client.data = { ...client.data, title: 'New track' };
  const refreshed = api.refresh(); callbacks.onKeyDown({ action, payload: { settings: {} } });
  await refreshed; await flush(); assert.deepEqual(seeks, []); assert.equal(action.alerts, 1); api.stop();
});

test('a seek press cannot survive visible entry removal, replacement or configuration change before resuming', async () => {
  for (const change of ['disappear', 'replace', 'configure']) {
    const { api, client, callbacks } = await runtime(); const action = key('seekback');
    api.visible.set(action.id, { action, settings: {} });
    client.data = { ...client.data, title: 'Track', position: 1000, duration: 100000 }; await api.refresh();
    const seeks = []; client.seek = async (args, options) => { if (options.valid()) seeks.push(args); };
    callbacks.onKeyDown({ action, payload: { settings: {} } });
    if (change === 'disappear') callbacks.onWillDisappear({ action });
    if (change === 'replace') api.visible.set(action.id, { action, settings: {} });
    if (change === 'configure') api.configure({ exePath: 'D:/New/spotifast.exe' });
    await flush(); assert.deepEqual(seeks, [], change); assert.equal(action.alerts, 1, change); api.stop();
  }
});

test('a seek macro without its own visible entry still uses the originally sampled state and age', async () => {
  let clock = 100; const { api, client, callbacks } = await runtime({ now: () => clock });
  const artwork = key('nowplaying'), macro = key('seekforward', 'macro');
  api.visible.set(artwork.id, { action: artwork, settings: {} });
  client.data = { ...client.data, title: 'Track', position: 1000, duration: 100000 }; await api.refresh();
  const seeks = []; client.seek = async (args, options) => { if (options.valid()) seeks.push({ args, age: options.ageMs, title: options.snapshot.title }); };
  clock = 200; callbacks.onKeyDown({ action: macro, payload: { settings: {}, isInMultiAction: true, userDesiredState: 0 } });
  clock = 350; await flush();
  assert.deepEqual(seeks, [{ args: ['seek', '10'], age: 250, title: 'Track' }]); assert.equal(macro.alerts, 0); api.stop();
});

test('diagnostics reflect inspector connection checks without any visible keys', async () => {
  const { api, client, messages, select } = await runtime();
  const action = key('playlist'); select(action);
  client.data = { ...client.data, state: 'playing', title: 'PrivateTrack' };
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  assert.equal(messages.at(-1).online, true);
  await api.inspectorRequest({ action, payload: { type: 'diagnostics' } });
  const report = messages.at(-1).report;
  assert.equal(api.visible.size, 0);
  assert.equal(client.reads, 1, 'Diagnostics reuse the explicit status check without another player read');
  assert.equal(report.connection, 'online');
  assert.equal(report.playback, 'available');
  assert.equal(report.status, null);
  assert.doesNotMatch(JSON.stringify(report), /PrivateTrack/);

  client.data = { ...client.data, state: 'stopped', title: '' };
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  await api.inspectorRequest({ action, payload: { type: 'diagnostics' } });
  assert.equal(messages.at(-1).report.connection, 'online');
  assert.equal(messages.at(-1).report.status.category, 'no-playback');

  client.snapshotError = new Error('Disconnected');
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  await api.inspectorRequest({ action, payload: { type: 'diagnostics' } });
  assert.equal(messages.at(-1).report.connection, 'offline');
  assert.equal(messages.at(-1).report.playback, 'none');
  api.stop();
});

test('a stale inspector result cannot mark a new diagnostic configuration online', async () => {
  const { api, client, messages, select } = await runtime();
  const action = key('playlist'), other = key('playlist', 'other'); select(action);
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  const pending = deferred(); client.snapshot = () => pending.promise;
  const request = api.inspectorRequest({ action, payload: { type: 'status' } });
  await flush();
  api.configure({ exePath: 'D:/New/spotifast.exe' }); select(other);
  pending.resolve({ ...client.data, title: 'Old configuration track' }); await request;
  await api.inspectorRequest({ action: other, payload: { type: 'diagnostics' } });
  assert.equal(messages.at(-1).report.connection, 'offline');
  assert.equal(messages.at(-1).report.playback, 'none');
  api.stop();
});

test('device inventory results preserve the diagnostic state from the latest connection check', async () => {
  const { api, client, messages, select } = await runtime();
  const action = key('device'); select(action);
  client.data = { ...client.data, state: 'playing', title: 'PrivateTrack', device: 'PrivateDevice' };
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  client.devices = async () => { throw new LocalizedError('devicesInvalid'); };
  await api.inspectorRequest({ action, payload: { type: 'devices' } });
  assert.equal(messages.at(-1).failed, true);
  await api.inspectorRequest({ action, payload: { type: 'diagnostics' } });
  assert.equal(messages.at(-1).report.connection, 'online');
  assert.equal(messages.at(-1).report.playback, 'available');
  assert.doesNotMatch(JSON.stringify(messages.at(-1).report), /PrivateTrack|PrivateDevice/);

  client.snapshotError = new Error('Disconnected');
  await api.inspectorRequest({ action, payload: { type: 'status' } });
  client.devices = async () => [{ id: 'speaker', name: 'PrivateDevice', active: true }];
  await api.inspectorRequest({ action, payload: { type: 'devices' } });
  await api.inspectorRequest({ action, payload: { type: 'diagnostics' } });
  assert.equal(messages.at(-1).report.connection, 'offline');
  assert.equal(messages.at(-1).report.playback, 'none');
  assert.doesNotMatch(JSON.stringify(messages.at(-1).report), /PrivateTrack|PrivateDevice/);
  assert.equal(client.reads, 2, 'Device inventories and diagnostics do not add connection reads');
  api.stop();
});
