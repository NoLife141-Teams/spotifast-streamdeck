const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const translations = require('./ui/i18n.js');
const spotifyLinks = require('./ui/spotify.js');
const source = fs.readFileSync(process.argv[2] || path.join(__dirname, 'ui/settings.js'), 'utf8');
function inspector({ action = 'playlist', settings = {}, globals = {}, ready = true, clipboard } = {}) {
  const elements = new Map(); const element = id => { if (!elements.has(id)) elements.set(id, { value: '', checked: false, hidden: false, disabled: false, style: {}, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }, replaceChildren(...children) { this.children = children; }, focus() { this.focused = true; }, select() { this.selected = true; } }); return elements.get(id); };
  class Socket { static OPEN = 1; constructor() { this.readyState = 0; this.messages = []; Socket.last = this; } send(text) { this.messages.push(JSON.parse(text)); } }
  const window = {}, document = { createElement: () => ({}), activeElement: null, documentElement: {}, getElementById: element, querySelectorAll: () => [] };
  vm.runInNewContext(source, { window, document, WebSocket: Socket, SpotifastI18n: translations, SpotifastSpotify: spotifyLinks, navigator: { clipboard } });
  window.connectElgatoStreamDeckSocket(28196, 'live-inspector', 'registerPropertyInspector', '{}', JSON.stringify({ action: 'rocks.spotifast.streamdeck.' + action, context: 'different-instance', payload: { settings: { uri: 'spotify:playlist:Old', step: 5, showText: true, preserved: 'keep', ...settings } } }));
  const socket = Socket.last; socket.readyState = Socket.OPEN; socket.onopen();
  const receive = (event, payload) => socket.onmessage({ data: JSON.stringify({ event, payload }) });
  const sent = event => socket.messages.filter(message => message.event === event);
  if (ready) receive('didReceiveGlobalSettings', { settings: { preservedGlobal: true, ...globals } });
  return { element, socket, document, receive, sent };
}

test('registration and all outbound commands preserve property-inspector routing', () => {
  const { socket, element, sent } = inspector();
  assert.deepEqual(socket.messages[0], { event: 'registerPropertyInspector', uuid: 'live-inspector' });
  element('check').onclick(); element('open').onclick(); element('uri').value = 'https://open.spotify.com/playlist/Selected'; element('uri').onchange();
  for (const message of socket.messages.slice(1)) { assert.equal(message.context, 'live-inspector'); assert.equal(message.action, 'rocks.spotifast.streamdeck.playlist'); }
  assert.equal(sent('sendToPlugin')[0].payload.type, 'status'); assert.equal(sent('sendToPlugin').at(-1).payload.type, 'open'); assert.ok(sent('sendToPlugin')[0].payload.requestId);
  assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
});

test('R03: global controls remain disabled and cannot overwrite settings before they load', () => {
  const { element, receive, sent } = inspector({ ready: false });
  assert.equal(element('language').disabled, true); assert.equal(element('exe').disabled, true); assert.equal(element('check').disabled, true);
  element('language').value = 'fr'; element('language').onchange(); assert.equal(sent('setGlobalSettings').length, 0); assert.equal(sent('sendToPlugin').length, 0);
  receive('didReceiveGlobalSettings', { settings: { exePath: 'D:/Portable/spotifast.exe', preservedGlobal: true } });
  assert.equal(element('language').disabled, false); element('language').value = 'fr'; element('language').onchange(); const save = sent('setGlobalSettings').at(-1);
  assert.equal(save.payload.exePath, 'D:/Portable/spotifast.exe'); assert.equal(save.payload.preservedGlobal, true); assert.equal(save.payload.language, 'fr');
});

test('R03: a global edit waits for its saved value, preserving fields and ignoring older replies', () => {
  const { element, receive, sent, document } = inspector({ globals: { language: 'en', exePath: 'D:/Portable/spotifast.exe' } });
  element('language').value = 'fr'; element('language').onchange(); assert.equal(element('language').disabled, true); assert.equal(document.documentElement.lang, 'fr');
  receive('didReceiveGlobalSettings', { settings: { language: 'en', exePath: 'D:/Portable/spotifast.exe' } }); assert.equal(element('language').disabled, true); assert.equal(document.documentElement.lang, 'fr');
  const save = sent('setGlobalSettings').at(-1).payload; receive('didReceiveGlobalSettings', { settings: save }); assert.equal(element('language').disabled, false);
  element('exe').value = ' E:/New/spotifast.exe '; element('exe').onchange(); const latest = sent('setGlobalSettings').at(-1).payload;
  assert.equal(latest.exePath, 'E:/New/spotifast.exe'); assert.equal(latest.language, 'fr');
  receive('didReceiveGlobalSettings', { settings: save }); assert.equal(element('exe').value, 'E:/New/spotifast.exe'); assert.equal(element('exe').disabled, true);
  receive('didReceiveGlobalSettings', { settings: latest }); assert.equal(element('exe').disabled, false);
});

test('R06: received action settings are preserved when changing another field', () => {
  const { element, receive, sent } = inspector();
  receive('didReceiveSettings', { settings: { uri: 'spotify:playlist:New', step: 10, showText: true, unknown: 'preserve' } });
  assert.equal(element('uri').value, 'spotify:playlist:New'); assert.equal(element('step').value, 10);
  element('showText').checked = false; element('showText').onchange(); const save = sent('setSettings').at(-1).payload;
  assert.equal(save.uri, 'spotify:playlist:New'); assert.equal(save.step, 10); assert.equal(save.unknown, 'preserve'); assert.equal(save.showText, false); assert.equal(sent('getSettings').length, 1);
});

test('R06: editing one field does not clobber the latest other fields or a focused draft', () => {
  const { element, receive, sent, document } = inspector(); document.activeElement = element('uri'); element('uri').value = 'spotify:playlist:Draft';
  receive('didReceiveSettings', { settings: { uri: 'spotify:playlist:Remote', step: 15, showText: true } }); assert.equal(element('uri').value, 'spotify:playlist:Draft');
  element('showText').checked = false; element('showText').onchange(); assert.equal(sent('setSettings').at(-1).payload.uri, 'spotify:playlist:Remote'); assert.equal(sent('setSettings').at(-1).payload.step, 15);
  element('uri').onchange(); assert.equal(sent('setSettings').at(-1).payload.uri, 'spotify:playlist:Draft');
});

test('R07: old status replies never replace the latest request result', () => {
  const { element, receive, sent } = inspector(); const old = sent('sendToPlugin').at(-1).payload.requestId; element('check').onclick(); const latest = sent('sendToPlugin').at(-1).payload.requestId;
  receive('sendToPropertyInspector', { type: 'status', messageKey: 'connected', online: true, requestId: latest }); assert.match(element('status').textContent, /Choose a track/);
  receive('sendToPropertyInspector', { type: 'status', messageKey: 'commandFailed', online: false, requestId: old }); assert.match(element('status').textContent, /Choose a track/);
});

test('R13: volume steps are rounded, bounded and redisplayed exactly as executed', () => {
  const { element, sent } = inspector({ action: 'volumeup' });
  for (const [input, expected] of [['1.9', 2], ['99', 25], ['-1', 1], ['', 5], ['Infinity', 5]]) {
    element('step').value = input; element('step').onchange(); assert.equal(sent('setSettings').at(-1).payload.step, expected); assert.equal(Number(element('step').value), expected);
  }
});

test('Volume and Multimedia are separate encoder actions with separate settings', () => {
  const volume = inspector({ action: 'volume' });
  assert.equal(volume.element('volume').hidden, false);
  assert.equal(volume.element('multimedia').hidden, true);
  assert.match(volume.element('help').textContent, /adjust Spotifast volume/);
  const multimedia = inspector({ action: 'multimedia' });
  assert.equal(multimedia.element('volume').hidden, true);
  assert.equal(multimedia.element('multimedia').hidden, false);
  assert.match(multimedia.element('help').textContent, /clockwise for next/);
  assert.equal(multimedia.sent('setSettings').length, 0);
  assert.doesNotMatch(source, /rotationMode/);
});

test('both languages translate messages immediately and preserve unknown global fields', () => {
  const { element, receive, sent, document } = inspector(); element('language').value = 'fr'; element('language').onchange(); receive('didReceiveGlobalSettings', { settings: sent('setGlobalSettings').at(-1).payload });
  receive('sendToPropertyInspector', { type: 'status', messageKey: 'connected', online: true }); assert.equal(document.documentElement.lang, 'fr'); assert.match(element('status').textContent, /Choisis un morceau/);
  element('language').value = 'en'; element('language').onchange(); assert.equal(document.documentElement.lang, 'en'); assert.match(element('help').textContent, /Spotifast must/); assert.equal(sent('setGlobalSettings').at(-1).payload.preservedGlobal, true);
});

test('lost socket disables edits and displays a localized recovery message', () => {
  const { element, socket, sent } = inspector(); socket.onerror(); assert.equal(element('uri').disabled, true); assert.equal(element('language').disabled, true); assert.match(element('status').textContent, /Connection to Stream Deck was lost/);
  const before = socket.messages.length; element('uri').onchange(); element('language').onchange(); element('check').onclick(); assert.equal(socket.messages.length, before); assert.equal(sent('setSettings').length, 0);
});

test('artwork scrolling and remaining time default on and preserve each other when edited', () => {
  const { element, sent, receive } = inspector({ action: 'nowplaying' });
  assert.equal(element('text').hidden, false);
  assert.equal(element('scrollText').checked, true);
  assert.equal(element('showRemaining').checked, true);
  element('scrollText').checked = false; element('scrollText').onchange();
  const saved = sent('setSettings').at(-1).payload; receive('didReceiveSettings', { settings: saved });
  element('showRemaining').checked = false; element('showRemaining').onchange();
  assert.equal(sent('setSettings').at(-1).payload.scrollText, false);
  assert.equal(sent('setSettings').at(-1).payload.showRemaining, false);
  assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
});

test('hiding captions disables scrolling but leaves remaining time available', () => {
  const { element, receive } = inspector({ action: 'nowplaying', settings: { showText: false, scrollText: true, showRemaining: true } });
  assert.equal(element('scrollText').disabled, true);
  assert.equal(element('captionLayout').disabled, true);
  assert.equal(element('showRemaining').disabled, false);
  receive('didReceiveSettings', { settings: { showText: true, scrollText: false, showRemaining: false } });
  assert.equal(element('scrollText').disabled, false);
  assert.equal(element('captionLayout').disabled, false);
  assert.equal(element('scrollText').checked, false);
  assert.equal(element('showRemaining').checked, false);
});

test('one-line layout is the default and changing layouts preserves all other settings', () => {
  const { element, receive, sent } = inspector({ action: 'nowplaying' });
  assert.equal(element('captionLayout').value, 'compact');
  receive('didReceiveSettings', { settings: { captionLayout: 'twoLines', showText: true, scrollText: false, showRemaining: false, preserved: 'keep' } });
  assert.equal(element('captionLayout').value, 'twoLines');
  element('captionLayout').value = 'compact'; element('captionLayout').onchange();
  const save = sent('setSettings').at(-1).payload;
  assert.equal(save.captionLayout, 'compact'); assert.equal(save.scrollText, false); assert.equal(save.showRemaining, false); assert.equal(save.preserved, 'keep');
  receive('didReceiveSettings', { settings: save });
  element('showText').checked = false; element('showText').onchange();
  assert.equal(sent('setSettings').at(-1).payload.captionLayout, 'compact');
  assert.equal(element('captionLayout').disabled, true);
});

test('Spotify drafts are validated on input without saving or sending playback commands', () => {
  const { element, socket, sent } = inspector();
  const initialMessages = socket.messages.length, connectionStatus = element('status').textContent;
  for (const [value, invalid, message] of [
    ['https://example.com/playlist/ABC123', 'true', /Add a valid Spotify/],
    ['https://open.spotify.com/intl-fr/album/ABC123?si=shared', 'false', /format recognized/],
    ['spotify:track:ABC123', 'false', /format recognized/],
    ['   ', 'false', /Copy a Spotify link/]
  ]) {
    element('uri').value = value; element('uri').oninput();
    assert.equal(element('uri').attributes['aria-invalid'], invalid);
    assert.match(element('uriFeedback').textContent, message);
    assert.equal(element('status').textContent, connectionStatus);
  }
  assert.equal(socket.messages.length, initialMessages);
  assert.equal(sent('setSettings').length, 0);
});

test('stored links and focused drafts retain localized validation through settings updates', () => {
  const { element, receive, sent, document } = inspector({ settings: { uri: 'invalid link' }, globals: { language: 'fr' } });
  assert.equal(element('uri').attributes['aria-invalid'], 'true');
  assert.match(element('uriFeedback').textContent, /Ajoute un lien/);
  element('language').value = 'en'; element('language').onchange();
  receive('didReceiveGlobalSettings', { settings: sent('setGlobalSettings').at(-1).payload });
  assert.match(element('uriFeedback').textContent, /Add a valid Spotify/);
  document.activeElement = element('uri'); element('uri').value = 'spotify:track:Draft123'; element('uri').oninput();
  receive('didReceiveSettings', { settings: { uri: 'invalid remote value', preserved: 'keep' } });
  assert.equal(element('uri').value, 'spotify:track:Draft123');
  assert.equal(element('uri').attributes['aria-invalid'], 'false');
  assert.match(element('uriFeedback').textContent, /format recognized/);
  document.activeElement = null;
  receive('didReceiveSettings', { settings: { uri: 'https://wrong.test/link' } });
  assert.equal(element('uri').attributes['aria-invalid'], 'true');
});

test('link feedback updates after trimming, saving and clearing a setting', () => {
  const { element, receive, sent } = inspector();
  element('uri').value = '  spotify:playlist:ABC123  '; element('uri').onchange();
  const saved = sent('setSettings').at(-1).payload;
  assert.equal(saved.uri, 'spotify:playlist:ABC123'); assert.equal(saved.preserved, 'keep');
  receive('didReceiveSettings', { settings: saved });
  assert.match(element('uriFeedback').textContent, /format recognized/);
  element('uri').value = ''; element('uri').onchange();
  assert.equal(sent('setSettings').at(-1).payload.uri, '');
  assert.equal(element('uri').attributes['aria-invalid'], 'false');
  assert.match(element('uriFeedback').textContent, /Copy a Spotify link/);
});

test('absolute volume is isolated, bounded, and preserves other profile settings', () => {
  const { element, sent } = inspector({ action: 'setvolume' });
  assert.equal(element('absoluteVolume').hidden, false);
  assert.equal(element('volume').hidden, true);
  assert.equal(element('volumePercent').value, 50);
  for (const [value, expected] of [['0', 0], ['100', 100], ['-1', 0], ['101', 100], ['25.6', 26], ['NaN', 50], ['', 50]]) {
    element('volumePercent').value = value; element('volumePercent').onchange();
    assert.equal(sent('setSettings').at(-1).payload.volumePercent, expected);
    assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
  }
  assert.equal(inspector({ action: 'volumeup' }).element('absoluteVolume').hidden, true);
});

test('seek settings are isolated, normalized, and preserve profile fields', () => {
  const { element, sent } = inspector({ action: 'seekback' });
  assert.equal(element('seek').hidden, false); assert.equal(element('seekSeconds').value, 10);
  for (const [value, expected] of [['', 10], ['Infinity', 10], ['0', 1], ['25.5', 26], ['99999', 3600]]) {
    element('seekSeconds').value = value; element('seekSeconds').onchange();
    assert.equal(sent('setSettings').at(-1).payload.seekSeconds, expected);
    assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
  }
  assert.equal(inspector({ action: 'restart' }).element('seek').hidden, true);
});

test('diagnostics preview is explicit and copy uses only the exact displayed report', async () => {
  const copied = [], { element, receive, sent } = inspector({ clipboard: { async writeText(value) { copied.push(value); } } });
  assert.equal(sent('sendToPlugin').some(message => message.payload.type === 'diagnostics'), false);
  assert.equal(element('copyDiagnostic').disabled, true);
  element('diagnose').onclick(); const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  const report = { pluginVersion: '0.2.7.0', status: { category: 'offline', messageKey: 'unavailable', actionKey: 'diagnosticActionOpen' }, recentErrors: [] };
  receive('sendToPropertyInspector', { type: 'diagnostics', requestId: 'old', report });
  assert.equal(element('diagnosticPreview').hidden, true);
  receive('sendToPropertyInspector', { type: 'diagnostics', requestId, report });
  assert.equal(element('diagnosticPreview').hidden, false); assert.equal(element('copyDiagnostic').disabled, false);
  assert.match(element('diagnosticPreview').value, /Open Spotifast, then check/);
  await element('copyDiagnostic').onclick();
  assert.deepEqual(copied, [element('diagnosticPreview').value]); assert.equal(element('diagnosticStatus').textContent, 'Diagnostic copied.');
  assert.equal(sent('setSettings').length, 0); assert.equal(sent('setGlobalSettings').length, 0);
});

test('diagnostics have a manual copy fallback and keep status replies independent', async () => {
  const { element, receive, sent } = inspector(); const statusId = sent('sendToPlugin').at(-1).payload.requestId;
  element('diagnose').onclick(); const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  receive('sendToPropertyInspector', { type: 'diagnostics', requestId, report: { recentErrors: [] } });
  receive('sendToPropertyInspector', { type: 'status', requestId: statusId, messageKey: 'connected', online: true });
  assert.match(element('status').textContent, /Choose a track/);
  await element('copyDiagnostic').onclick();
  assert.equal(element('diagnosticPreview').selected, true); assert.match(element('diagnosticStatus').textContent, /Ctrl\+C/);
});

test('shortcut names are optional, Unicode-safe, and preserve old settings and action identifiers', () => {
  const { element, receive, sent } = inspector({ settings: { uri: 'spotify:track:ABC123' } });
  assert.equal(element('displayName').value, '');
  element('displayName').value = '  Cafe\u0301 🎶\nFocus '; element('displayName').onchange();
  const save = sent('setSettings').at(-1);
  assert.equal(save.action, 'rocks.spotifast.streamdeck.playlist');
  assert.equal(save.payload.displayName, 'Café 🎶 Focus');
  assert.equal(save.payload.uri, 'spotify:track:ABC123'); assert.equal(save.payload.preserved, 'keep');
  receive('didReceiveSettings', { settings: save.payload });
  element('uri').value = 'spotify:show:DEF456'; element('uri').onchange();
  assert.equal(sent('setSettings').at(-1).payload.displayName, 'Café 🎶 Focus');
});

test('all five supported link types have accurate English and French feedback', () => {
  for (const language of ['en', 'fr']) {
    const { element } = inspector({ globals: { language } });
    for (const type of ['playlist', 'album', 'track', 'artist', 'show']) {
      element('uri').value = 'spotify:' + type + ':ABC123'; element('uri').oninput();
      assert.ok(element('uriFeedback').textContent.includes(translations.messages[language]['linkType_' + type]));
      assert.equal(element('uri').attributes['aria-invalid'], 'false');
    }
  }
});

test('the Next key stores its artwork option independently and defaults to the arrow', () => {
  const { element, sent } = inspector({ action: 'next' });
  assert.equal(element('nextArtwork').hidden, false);
  assert.equal(element('showNextArtwork').checked, false);
  element('showNextArtwork').checked = true;
  element('showNextArtwork').onchange();
  assert.equal(sent('setSettings').at(-1).payload.showNextArtwork, true);
  assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
  assert.equal(inspector({ action: 'previous' }).element('nextArtwork').hidden, true);
});

test('the Previous key stores its own opt-in artwork setting', () => {
  const { element, sent } = inspector({ action: 'previous', settings: { showNextArtwork: true } });
  assert.equal(element('previousArtwork').hidden, false);
  assert.equal(element('nextArtwork').hidden, true);
  assert.equal(element('showPreviousArtwork').checked, false);
  element('showPreviousArtwork').checked = true; element('showPreviousArtwork').onchange();
  assert.equal(sent('setSettings').at(-1).payload.showPreviousArtwork, true);
  assert.equal(sent('setSettings').at(-1).payload.showNextArtwork, true);
  assert.equal(inspector({ action: 'next' }).element('previousArtwork').hidden, true);
});

test('elapsed/progress default off and preview requests preserve existing fields without playback commands', () => {
  const { element, sent, receive } = inspector({ action: 'nowplaying' });
  assert.equal(element('showElapsed').checked, false); assert.equal(element('showProgress').checked, false); assert.equal(element('showRemaining').checked, true);
  const first = sent('sendToPlugin').filter(message => message.payload.type === 'preview').at(-1).payload;
  assert.ok(first.requestId);
  const statusCount = sent('sendToPlugin').filter(message => message.payload.type === 'status').length;
  element('showElapsed').checked = true; element('showElapsed').onchange();
  const save = sent('setSettings').at(-1).payload;
  assert.equal(save.showElapsed, true); assert.equal(save.preserved, 'keep');
  const latest = sent('sendToPlugin').at(-1).payload;
  assert.equal(latest.type, 'preview'); assert.equal(latest.settings.showElapsed, true); assert.equal(latest.settings.preserved, undefined);
  receive('sendToPropertyInspector', { type: 'preview', requestId: first.requestId, image: 'data:image/svg+xml;base64,T0xE', messageKey: 'previewLive' });
  assert.notEqual(element('artworkPreview').src, 'data:image/svg+xml;base64,T0xE');
  receive('sendToPropertyInspector', { type: 'preview', requestId: latest.requestId, image: 'data:image/svg+xml;base64,TkVX', messageKey: 'previewLive' });
  assert.equal(element('artworkPreview').src, 'data:image/svg+xml;base64,TkVX'); assert.match(element('previewStatus').textContent, /current player state/);
  assert.equal(sent('sendToPlugin').filter(message => message.payload.type === 'status').length, statusCount);
  assert.equal(sent('sendToPlugin').some(message => message.payload.type === 'open'), false);
});

test('preview hides stale artwork offline and refuses external image sources', () => {
  const { element, sent, receive, socket } = inspector({ action: 'nowplaying' });
  const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  receive('sendToPropertyInspector', { type: 'preview', requestId, image: 'https://untrusted.example/track', messageKey: 'previewOffline', online: false });
  assert.equal(element('artworkPreview').src, '../imgs/music.png'); assert.match(element('previewStatus').textContent, /unavailable/);
  socket.onerror(); assert.equal(element('showElapsed').disabled, true); assert.equal(element('showProgress').disabled, true); assert.match(element('previewStatus').textContent, /Connection to Stream Deck was lost/);
});

test('device list is fetched only explicitly and selection never transfers or chooses a first device', () => {
  const { element, receive, sent } = inspector({ action: 'device' });
  assert.equal(element('devices').hidden, false); assert.equal(element('deviceId').disabled, true);
  assert.equal(sent('sendToPlugin').filter(message => message.payload.type === 'devices').length, 0);
  element('refreshDevices').onclick(); const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  assert.equal(element('refreshDevices').disabled, true);
  receive('sendToPropertyInspector', { type: 'devices', requestId, devices: [{ id: 'a', name: '<Kitchen>', kind: 'Speaker', active: false }, { id: 'b', name: '<Kitchen>', kind: 'Speaker', active: true }], messageKey: 'devicesRefreshed' });
  assert.equal(element('deviceId').value, ''); assert.equal(element('deviceId').disabled, false);
  assert.match(element('deviceId').children[1].textContent, /<Kitchen>.*a$/); assert.match(element('deviceId').children[2].textContent, /<Kitchen>.*b$/);
  assert.equal(sent('setSettings').length, 0);
  element('deviceId').value = 'b'; element('deviceId').onchange();
  assert.equal(sent('setSettings').at(-1).payload.deviceId, 'b');
  assert.equal(sent('setSettings').at(-1).payload.preserved, 'keep');
  assert.equal(sent('sendToPlugin').at(-1).payload.type, 'devices');
  element('deviceId').value = 'arbitrary'; element('deviceId').onchange(); assert.equal(sent('setSettings').length, 1);
});

test('saved missing devices survive refresh without substitution and old replies cannot replace a new list', () => {
  const { element, receive, sent } = inspector({ action: 'device', settings: { deviceId: 'saved' } });
  assert.equal(element('deviceId').value, 'saved'); assert.equal(element('deviceId').children.at(-1).disabled, true);
  element('refreshDevices').onclick(); const first = sent('sendToPlugin').at(-1).payload.requestId;
  receive('sendToPropertyInspector', { type: 'devices', requestId: first, devices: [], messageKey: 'devicesEmpty' });
  element('refreshDevices').onclick(); const second = sent('sendToPlugin').at(-1).payload.requestId;
  receive('sendToPropertyInspector', { type: 'devices', requestId: second, devices: [{ id: 'new', name: 'Phone', kind: 'Smartphone', active: true }], messageKey: 'devicesRefreshed' });
  receive('sendToPropertyInspector', { type: 'devices', requestId: first, devices: [{ id: 'wrong', name: 'Old', kind: 'Speaker', active: false }] });
  assert.equal(element('deviceId').children[1].value, 'new'); assert.equal(element('deviceId').value, 'saved');
  assert.equal(sent('setSettings').length, 0);
});

test('device request state is cleared by executable changes or disconnect and status shows actual active name', () => {
  const { element, receive, sent, socket } = inspector({ action: 'device' });
  receive('sendToPropertyInspector', { type: 'status', online: true, messageKey: 'connected', activeDevice: 'Kitchen' });
  assert.match(element('activeDevice').textContent, /Kitchen/);
  element('refreshDevices').onclick(); const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  element('exe').value = 'D:/New/spotifast.exe'; element('exe').onchange();
  receive('sendToPropertyInspector', { type: 'devices', requestId, devices: [{ id: 'old', name: 'Old', kind: 'Speaker', active: false }] });
  assert.equal(element('deviceId').disabled, true); assert.equal(element('deviceId').children.length, 1);
  socket.onclose(); assert.equal(element('refreshDevices').disabled, true); assert.match(element('activeDevice').textContent, /No active device/);
});

test('a cancelled device request releases the inspector refresh button after a language change', () => {
  const { element, receive, sent } = inspector({ action: 'device', globals: { language: 'en' } });
  element('refreshDevices').onclick();
  const requestId = sent('sendToPlugin').at(-1).payload.requestId;
  element('language').value = 'fr';
  element('language').onchange();
  receive('didReceiveGlobalSettings', { settings: { language: 'fr' } });
  assert.equal(element('refreshDevices').disabled, true);
  receive('sendToPropertyInspector', { type: 'devices', requestId, devices: [], messageKey: 'deviceStale', failed: true });
  assert.equal(element('refreshDevices').disabled, false);
  assert.equal(element('deviceId').disabled, true);
  element('refreshDevices').onclick();
  assert.equal(sent('sendToPlugin').at(-1).payload.type, 'devices');
  assert.notEqual(sent('sendToPlugin').at(-1).payload.requestId, requestId);
});
