import { artworkSettings, playbackDisplay, playbackOverlays, playbackTrack, samePlaybackTrack } from './playback-display.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { ArtworkRenderer, artworkClockFrame, firstChangedFrame, nextScrollFrame, scrollOffset, transportArtwork } from './artwork.mjs';
import { LocalizedError, UUID, actions, Spotifast, ArtworkCache, shortText, commandFor, absoluteVolume, seekSeconds, seekTrack } from './core.mjs';
import translations from '../streamdeck/ui/i18n.js';
import spotifyLinks from '../streamdeck/ui/spotify.js';

const EMPTY_CLOCK_FRAME = artworkClockFrame({});
const transportArtworkSetting = { next: 'showNextArtwork', previous: 'showPreviousArtwork' };
const sameHistoryArtwork = (left, right) => (left?.artUrl ?? '') === (right?.artUrl ?? '');

// Spotifast can refine a cached whole-second duration when playback resumes.
function sameHistoryTrack(left, right) {
  // A recording whose artwork is still loading must not replace an earlier cover.
  return samePlaybackTrack(left, right, { allowRoundedDuration: sameHistoryArtwork(left, right) });
}

function playbackReturnedToStart(previous, current) {
  const boundaryWindowMs = 5_000;
  const stillRepeatingTrack = previous?.repeat === 'track' && current.repeat === 'track';
  return (previous?.state === 'playing' || previous?.state === 'paused') && !stillRepeatingTrack &&
    Number.isFinite(previous.duration) && previous.duration > 0 &&
    Number.isFinite(previous.position) && Number.isFinite(current.position) &&
    current.position <= boundaryWindowMs && previous.position - current.position > boundaryWindowMs;
}

export function createRuntime(streamDeck, {
  client = new Spotifast(), artwork = new ArtworkCache(), artworkRenderer = new ArtworkRenderer(),
  timers = { setTimeout, clearTimeout }, now = () => performance.now()
} = {}) {
  let t = translations.createTranslator(translations.resolveLanguage('auto', streamDeck.info.application.language));
  const visible = new Map(), artworkRequests = new Map();
  const feedbackWrites = new Map();
  let state, online = false, refreshing, refreshAgain = false, readingNextArtwork, configured = false, configuration = 0;
  let lastError = '', uiSession = 0, refreshTimer, commandRefreshPending = false;
  const uiRevisions = new Map(), diagnostics = createDiagnostics();
  let diagnosticOnline = false, diagnosticHasPlayback = false;
  let failures = 0, retryRevision = 0;
  let sampledAt = 0, animationTimer, animationDeadline = Infinity, animating, started = false;
  let playbackRequest, preview;
  let observedTrack, previousRequest;
  const previousTracks = [];
  let resolveConfigured;
  const ready = new Promise(resolve => { resolveConfigured = resolve; });
  const suffix = action => action.manifestId.slice(UUID.length + 1);
  function transportArtworkEnabled(action, settings) {
    const field = transportArtworkSetting[suffix(action)];
    return field !== undefined && settings[field] === true;
  }
  const watchesSavedQueue = () => [...visible.values()].some(entry => entry.transportArtworkEnabled && suffix(entry.action) === 'next');
  function artworkUrl(entry) {
    if (!online) return;
    const id = suffix(entry.action);
    if (entry.transportArtworkEnabled) return id === 'next' ? state.nextArtworkUrl : previousTracks.at(-1)?.artUrl;
    if (['nowplaying', 'volume', 'multimedia'].includes(id)) return state.artUrl;
  }
  const report = error => streamDeck.logger.error(error);
  const userError = error => error.messageKey || (error.killed ? 'commandTimeout' : 'commandFailed');
  const statusPayload = (connected, messageKey, title, activeDevice) => ({
    type: 'status', online: connected, messageKey, trackTitle: title, activeDevice, message: t(messageKey, { title })
  });
  const invalidate = entry => { entry.signature = undefined; entry.renderRevision = (entry.renderRevision || 0) + 1; };
  function resetRenderedEntry(entry) {
    invalidate(entry);
    entry.renderedPicture = undefined;
    entry.renderedFeedback = undefined;
  }
  const trackKey = snapshot => JSON.stringify([snapshot?.title, snapshot?.artists, snapshot?.album, snapshot?.artUrl]);
  function resetPreviousTracks() {
    previousTracks.length = 0;
    observedTrack = previousRequest = undefined;
  }
  function observeTrack(snapshot, previousSnapshot) {
    if (!snapshot?.title || snapshot.state === 'stopped') { resetPreviousTracks(); return; }
    if (observedTrack && observedTrack.device !== snapshot.device) resetPreviousTracks();
    // A position reset or artwork change can identify a transition that a retained
    // precise duration would hide. Compare adjacent reported durations when possible.
    const reportedDuration = previousSnapshot?.duration;
    const compareReportedDuration = observedTrack && Number.isFinite(reportedDuration) && reportedDuration > 0 &&
      (playbackReturnedToStart(previousSnapshot, snapshot) || !sameHistoryArtwork(observedTrack, snapshot));
    const sameTrack = compareReportedDuration
      ? samePlaybackTrack({ ...observedTrack, duration: reportedDuration }, snapshot)
      : sameHistoryTrack(observedTrack, snapshot);
    const current = { ...playbackTrack(snapshot, sameTrack ? observedTrack : undefined), device: snapshot.device,
      artUrl: snapshot.artUrl || (sameTrack ? observedTrack.artUrl : undefined) };
    if (sameTrack && observedTrack.duration % 1_000 && current.duration % 1_000 === 0) {
      current.duration = observedTrack.duration;
    }
    if (observedTrack && !sameTrack) {
      const rewind = sameHistoryTrack(previousRequest?.origin, observedTrack) && now() <= previousRequest.expires ? previousRequest : undefined;
      let reached = -1;
      if (rewind) {
        const firstCandidate = previousTracks.length - rewind.steps;
        reached = previousTracks.findLastIndex((track, index) => index >= firstCandidate && samePlaybackTrack(track, current));
        if (reached < 0) {
          reached = previousTracks.findLastIndex((track, index) => index >= firstCandidate && sameHistoryTrack(track, current));
        }
      }
      if (reached >= 0) {
        const remaining = rewind.steps - (previousTracks.length - reached);
        previousTracks.length = reached;
        previousRequest = remaining > 0 ? { ...rewind, origin: current, steps: remaining } : undefined;
      } else {
        previousTracks.push(observedTrack);
        if (previousTracks.length > 20) previousTracks.shift();
        previousRequest = undefined;
      }
    }
    observedTrack = current;
  }
  const badgeOpacity = (badge, clock) => badge ? Math.min(1, Math.max(0, (badge.until - clock) / 200)) : undefined;
  function clearPlaybackFeedback(entry) {
    timers.clearTimeout(entry.playbackFeedbackTimer);
    entry.playbackFeedbackTimer = undefined;
    entry.playbackFeedback = undefined;
  }
  function resetPlaybackFeedback() {
    playbackRequest = undefined;
    for (const entry of visible.values()) {
      if (entry.playbackFeedback) invalidate(entry);
      clearPlaybackFeedback(entry);
    }
  }
  function showPlaybackFeedback(entry, playbackState, snapshot) {
    clearPlaybackFeedback(entry);
    const feedback = entry.playbackFeedback = { state: playbackState, track: trackKey(snapshot), until: now() + 1000 };
    invalidate(entry);
    entry.playbackFeedbackTimer = timers.setTimeout(() => {
      if (visible.get(entry.action.id) !== entry || entry.playbackFeedback !== feedback) return;
      clearPlaybackFeedback(entry);
      invalidate(entry);
      render(entry).finally(updateAnimationTimer).catch(report);
    }, 1000);
  }
  function confirmPlayback(snapshot) {
    const request = playbackRequest;
    if (!request?.accepted) return;
    if (now() >= request.until || (request.track && request.track !== trackKey(snapshot))) {
      playbackRequest = undefined;
      return;
    }
    if (snapshot.state === request.before || !['playing', 'paused'].includes(snapshot.state) || (request.target && snapshot.state !== request.target)) return;
    playbackRequest = undefined;
    for (const entry of request.entries) {
      if (visible.get(entry.action.id) === entry) showPlaybackFeedback(entry, snapshot.state, snapshot);
    }
  }
  function updateDiagnosticConnection(snapshot) {
    diagnosticOnline = Boolean(snapshot);
    diagnosticHasPlayback = diagnosticOnline && Boolean(snapshot.title) && snapshot.state !== 'stopped';
  }
  function configure(settings = {}, { resetHistory = false } = {}) {
    resetPolling();
    const executable = settings.exePath ?? '';
    if (resetHistory || String(executable).trim() !== (client.customPath ?? '')) resetPreviousTracks();
    client.configure(executable);
    t = translations.createTranslator(translations.resolveLanguage(settings.language, streamDeck.info.application.language));
    configuration++;
    updateDiagnosticConnection();
    resetPlaybackFeedback();
    configured = true;
    resolveConfigured();
    for (const entry of visible.values()) resetRenderedEntry(entry);
    updateAnimationTimer();
  }
  function inspectorToken(action, requestId, scope = 'status') {
    if (streamDeck.ui.action?.id !== action.id) return;
    const revision = (uiRevisions.get(scope) ?? 0) + 1;
    uiRevisions.set(scope, revision);
    return { actionId: action.id, session: uiSession, revision, scope, requestId };
  }
  function currentInspector(token) {
    return token && token.session === uiSession && token.revision === uiRevisions.get(token.scope) && streamDeck.ui.action?.id === token.actionId;
  }
  async function sendStatus(token, payload) {
    if (currentInspector(token)) await streamDeck.ui.sendToPropertyInspector({ ...payload, ...(token.requestId === undefined ? {} : { requestId: token.requestId }) });
  }
  function formatTrackTime(value) {
    if (!Number.isFinite(value) || value < 0) return '--:--';
    const seconds = Math.floor(value / 1000), minutes = Math.floor(seconds / 60), rest = String(seconds % 60).padStart(2, '0');
    return minutes >= 60 ? Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') + ':' + rest : minutes + ':' + rest;
  }
  function multimediaFeedback(entry, snapshot, connected) {
    const elapsed = Math.max(0, now() - sampledAt), display = connected ? playbackDisplay(snapshot, elapsed) : {};
    return {
      artwork: entry.artImage ?? 'imgs/music.png',
      track: connected ? shortText(snapshot.title || t('noTrack').replace(/\n/g, ' '), 80) : t('offline'),
      artist: connected ? shortText(snapshot.artists || '', 80) : t('multimediaOfflineHint'),
      elapsed: formatTrackTime(display.positionMs),
      duration: formatTrackTime(snapshot?.duration),
      progress: Number.isFinite(display.progress) ? Math.round(display.progress * 100) : 0,
      shuffle: snapshot?.shuffle ? 'imgs/shuffle-active.png' : 'imgs/shuffle.png',
      previous: 'imgs/previous.png',
      playback: snapshot?.state === 'playing' ? 'imgs/pause-active.png' : 'imgs/play.png',
      next: 'imgs/next.png'
    };
  }
  async function sendFeedback(entry, feedback, config, current) {
    const { action } = entry;
    // Serialize writes to a context, including across profile reappearances.
    // The originating render reports its error if a previous write failed.
    const pending = feedbackWrites.get(action.id);
    if (pending) await pending.catch(() => {});
    if (!current()) return;

    const previous = entry.renderedFeedback;
    const changes = previous ? Object.fromEntries(Object.entries(feedback).filter(([key, value]) => value !== previous[key])) : feedback;
    if (!Object.keys(changes).length) return;

    const write = Promise.resolve().then(async () => {
      if (!current()) return;
      await action.setFeedback(changes);
      // A newer render still needs the actual values sent by this write.
      // A configuration reset or replacement context needs a full layout.
      if (visible.get(action.id) === entry && config === configuration) entry.renderedFeedback = feedback;
    }).finally(() => feedbackWrites.delete(action.id));
    feedbackWrites.set(action.id, write);
    await write;
  }
  async function render(entry, image, imageUrl) {
    const snapshot = state, connected = online, config = configuration;
    const revision = entry.renderRevision = (entry.renderRevision || 0) + 1;
    const current = () => started && visible.get(entry.action.id) === entry && revision === entry.renderRevision && snapshot === state && connected === online && config === configuration;
    const { action, settings } = entry;
    const id = suffix(action);
    const artUrl = artworkUrl(entry);
    if (entry.artUrl !== artUrl) {
      entry.artUrl = artUrl;
      entry.artImage = entry.transportImage = entry.artSampledAt = undefined;
    }
    if (image && imageUrl === artUrl) {
      if (entry.transportArtworkEnabled && entry.artImage !== image) entry.transportImage = transportArtwork(image, id);
      entry.artImage = image;
      entry.artSampledAt = now();
    }
    let title = '', picture, feedback, buttonState, scrollOffsets, clockFrame, artworkFrame;
    if (entry.transportArtworkEnabled) entry.managesTransportImage = true;
    if (entry.managesTransportImage) {
      picture = entry.transportImage ?? `imgs/${id}.png`;
    }
    if (!connected) {
      clearPlaybackFeedback(entry);
      entry.captionKey = undefined;
      entry.scrollWidths = undefined;
      entry.lastAnimationAt = undefined;
      title = t('openButton');
      if (id === 'nowplaying') picture = 'imgs/music.png';
      feedback = id === 'multimedia' ? multimediaFeedback(entry, undefined, false) : { title: 'Spotifast', value: t('offline'), indicator: 0, icon: 'imgs/music.png' };
      if (['playpause', 'nowplaying', 'shuffle', 'repeat', 'like'].includes(id)) buttonState = 0;
    } else {
      if (['playpause', 'nowplaying'].includes(id)) buttonState = snapshot.state === 'playing' ? 1 : 0;
      if (id === 'shuffle') buttonState = snapshot.shuffle ? 1 : 0;
      if (id === 'repeat') { buttonState = snapshot.repeat === 'off' ? 0 : 1; title = snapshot.repeat === 'track' ? '1' : ''; }
      if (id === 'like') buttonState = snapshot.saved === 'yes' ? 1 : 0;
      if (id === 'nowplaying') {
        picture = entry.artImage ?? 'imgs/music.png';
        const clock = now();
        const captionTitle = snapshot.title || t('noTrack'), captionArtists = snapshot.title ? snapshot.artists : '';
        const captionKey = JSON.stringify([captionTitle, captionArtists, snapshot.album, snapshot.duration, snapshot.artUrl, settings.showText, settings.scrollText, settings.captionLayout]);
        if (entry.captionKey !== captionKey) {
          entry.captionKey = captionKey;
          entry.captionStartedAt = clock;
          entry.scrollWidths = undefined;
          entry.scrollOffsets = undefined;
          entry.clockFrame = undefined;
          entry.lastAnimationAt = undefined;
        }
        const overlays = playbackOverlays(snapshot, settings, clock - sampledAt);
        if (entry.playbackFeedback && (clock >= entry.playbackFeedback.until || entry.playbackFeedback.state !== snapshot.state || entry.playbackFeedback.track !== trackKey(snapshot))) clearPlaybackFeedback(entry);
        const playbackFeedback = entry.playbackFeedback;
        const options = {
          showText: settings.showText !== false, scrollText: settings.scrollText !== false,
          captionLayout: settings.captionLayout === 'twoLines' ? 'twoLines' : 'compact',
          elapsedMs: Math.max(0, clock - entry.captionStartedAt), ...overlays,
          playbackFeedback: playbackFeedback?.state,
          feedbackOpacity: badgeOpacity(playbackFeedback, clock)
        };
        const cover = entry.artImage;
        artworkFrame = {
          snapshot, cover, showText: settings.showText, scrollText: settings.scrollText, captionLayout: settings.captionLayout,
          showRemaining: settings.showRemaining !== false, showElapsed: settings.showElapsed === true, showProgress: settings.showProgress === true,
          playbackFeedback, opacity: Math.round((options.feedbackOpacity ?? 1) * 100)
        };
        picture = await artworkRenderer.render(cover, captionTitle, captionArtists, options);
        const scrollWidths = entry.scrollWidths ?? await artworkRenderer.scrollingTextWidths(captionTitle, captionArtists, options);
        if (!current()) return;
        entry.scrollWidths = scrollWidths;
        scrollOffsets = scrollWidths.map(width => scrollOffset(width, options.elapsedMs));
        clockFrame = artworkClockFrame(overlays);
        entry.lastAnimationAt ??= clock;
      }
      if (id === 'playlist') title = spotifyLinks.shortcutName(settings.displayName);
      if (['volumeup', 'volumedown', 'mute'].includes(id)) title = snapshot.volume === null ? '' : snapshot.volume + '%';
      if (['seekback', 'seekforward'].includes(id)) title = (id === 'seekback' ? '−' : '+') + seekSeconds(settings) + 's';
      if (id === 'restart') title = '0:00';
      if (id === 'device') title = shortText(snapshot.device || t('noDevice'), 18);
      if (id === 'setvolume') title = absoluteVolume(settings) + '%';
      if (id === 'volume') feedback = { title: shortText(snapshot.title || t('volumeTitle'), 24), value: snapshot.volume === null ? '—' : snapshot.volume + '%', indicator: snapshot.volume ?? 0, icon: entry.artImage ?? 'imgs/volumeup.png' };
      if (id === 'multimedia') feedback = multimediaFeedback(entry, snapshot, true);
    }
    if (!current()) return;
    if (!action.isKey()) {
      if (feedback) await sendFeedback(entry, feedback, config, current);
      return;
    }
    // Keep image strings out of JSON serialization on every animation frame.
    const signature = { title, picture, buttonState };
    const previous = entry.signature;
    if (previous && previous.title === title && previous.picture === picture && previous.buttonState === buttonState &&
      (picture === undefined || entry.renderedPicture === picture)) {
      entry.scrollOffsets = scrollOffsets;
      entry.clockFrame = clockFrame;
      entry.artworkFrame = artworkFrame;
      entry.completedRenderRevision = revision;
      return;
    }
    if (buttonState !== undefined && (entry.signature === undefined || entry.renderedState !== buttonState)) await action.setState(buttonState);
    if (!current()) return;
    if (picture !== undefined && picture !== entry.renderedPicture) {
      // With no explicit state, setImage applies to both key states. An
      // overlapping render must recheck the image while this write is pending.
      entry.renderedPicture = undefined;
      await action.setImage(picture);
      if (!current()) return;
      entry.renderedPicture = picture;
    }
    if (entry.signature === undefined || entry.renderedTitle !== title) await action.setTitle(title);
    if (current()) {
      entry.scrollOffsets = scrollOffsets;
      entry.clockFrame = clockFrame;
      entry.artworkFrame = artworkFrame;
      entry.signature = signature; entry.renderedTitle = title; entry.renderedState = buttonState;
      entry.completedRenderRevision = revision;
    }
  }
  function needsArtworkStatusRender(entry) {
    const frame = entry.artworkFrame;
    if (!frame || entry.renderedPicture !== entry.signature.picture) return true;
    const { snapshot, cover, playbackFeedback } = frame;
    const { settings, scrollWidths } = entry;
    if (cover !== entry.artImage || playbackFeedback !== entry.playbackFeedback ||
      snapshot.title !== state.title || snapshot.artists !== state.artists || snapshot.album !== state.album ||
      snapshot.artUrl !== state.artUrl || snapshot.duration !== state.duration || snapshot.state !== state.state ||
      frame.showText !== settings.showText || frame.scrollText !== settings.scrollText || frame.captionLayout !== settings.captionLayout ||
      frame.showRemaining !== (settings.showRemaining !== false) || frame.showElapsed !== (settings.showElapsed === true) ||
      frame.showProgress !== (settings.showProgress === true)) return true;

    const clockCanChange = (frame.showRemaining || frame.showElapsed || frame.showProgress) &&
      (state.state === 'playing' || state.position !== snapshot.position);
    // Paused, stationary frames usually need neither a clock read nor formatting.
    if (!playbackFeedback && !scrollWidths.length && !clockCanChange) return false;
    const clock = now();
    if (playbackFeedback && (clock >= playbackFeedback.until || Math.round(badgeOpacity(playbackFeedback, clock) * 100) !== frame.opacity)) return true;
    if (scrollWidths.some((width, index) => scrollOffset(width, clock - entry.captionStartedAt) !== entry.scrollOffsets[index])) return true;
    return clockCanChange && artworkClockFrame(playbackOverlays(state, settings, clock - sampledAt))
      .some((value, index) => value !== entry.clockFrame[index]);
  }
  function needsStatusRender(entry, previous, wasOnline) {
    // A skipped render must never hide a reset, an unfinished write or a failed write.
    if (!entry.signature || entry.completedRenderRevision !== entry.renderRevision || wasOnline !== online) return true;
    if (!online) return false;
    switch (suffix(entry.action)) {
      case 'nowplaying': return needsArtworkStatusRender(entry);
      case 'next': case 'previous': return entry.transportArtworkEnabled && entry.artUrl !== artworkUrl(entry);
      case 'volume': case 'multimedia': return true;
      case 'playpause': return (previous.state === 'playing') !== (state.state === 'playing');
      case 'shuffle': return Boolean(previous.shuffle) !== Boolean(state.shuffle);
      case 'repeat': return (previous.repeat === 'off') !== (state.repeat === 'off') ||
        (previous.repeat === 'track') !== (state.repeat === 'track');
      case 'like': return (previous.saved === 'yes') !== (state.saved === 'yes');
      case 'volumeup': case 'volumedown': case 'mute': return previous.volume !== state.volume;
      case 'device': return previous.device !== state.device;
      default: return false;
    }
  }
  async function renderEntries(entries, image, url, includePreview = true) {
    const results = await Promise.allSettled(entries.map(entry => render(entry, image, url)));
    for (const result of results) if (result.status === 'rejected') report(result.reason);
    if (entries.length && includePreview) await renderPreview();
  }
  function artworkAnimationDeadline(entry, clock, fast = false) {
    if (!entry.scrollWidths) return Infinity;
    const { playbackFeedback, scrollWidths, settings, captionStartedAt } = entry;
    const period = fast || playbackFeedback || scrollWidths.length ? 100 : 1000;
    const first = (entry.lastAnimationAt ?? clock) + period;
    const nextTick = time => first + Math.max(0, Math.ceil((time - first) / period)) * period;
    // Widths can be available before the SDK accepts the first frame.
    const deliveredClockFrame = entry.clockFrame ?? EMPTY_CLOCK_FRAME;
    const clockChanged = at => artworkClockFrame(playbackOverlays(state, settings, at - sampledAt))
      .some((value, index) => value !== deliveredClockFrame[index]);
    const captionChanged = at => scrollWidths.some((width, index) =>
      scrollOffset(width, at - captionStartedAt) !== entry.scrollOffsets?.[index]);
    if (first <= clock && (captionChanged(clock) || (state.state === 'playing' && clockChanged(clock)))) return clock;
    const next = nextTick(clock);
    let deadline = entry.previewRetryAt ?? Infinity;
    // A rendered caption can hold at either end. Find the first changed
    // quantized frame on its existing 100 ms lane, even on wide tracks.
    for (let index = 0; index < scrollWidths.length; index++) {
      deadline = Math.min(deadline, captionStartedAt +
        nextScrollFrame(scrollWidths[index], next - captionStartedAt, period, entry.scrollOffsets?.[index]));
    }
    if (state.state === 'playing') {
      // Cached playback advances monotonically through its last clamped frame.
      deadline = Math.min(deadline, firstChangedFrame(next, sampledAt + 5000, period, clockChanged));
    }
    if (playbackFeedback) {
      // The badge is fully opaque before the fade. Keep the expiry timer as
      // a fallback when a fade frame does not fall before expiry.
      if (!entry.signature) deadline = Math.min(deadline, Math.max(clock, first));
      const fade = playbackFeedback.until - 200;
      if (first <= clock && clock > fade) return clock;
      const firstFade = first + Math.max(0, Math.floor((fade - first) / period) + 1) * period;
      deadline = Math.min(deadline, firstFade, playbackFeedback.until);
    }
    return deadline;
  }
  function previewAnimationDeadline(request, clock) {
    // Visible scrolling keys and badges previously drove preview clocks on
    // their fast lane. Keep that cadence without repainting stationary keys.
    for (const entry of visible.values()) {
      if (entry.playbackFeedback || entry.scrollWidths?.length) return artworkAnimationDeadline(request, clock, true);
    }
    return artworkAnimationDeadline(request, clock);
  }
  function entryAnimationDeadline(entry, clock) {
    const id = suffix(entry.action);
    if (id === 'nowplaying') return artworkAnimationDeadline(entry, clock);
    if (id !== 'multimedia' || state.state !== 'playing' || !Number.isFinite(state.position)) return Infinity;
    const deadline = Math.max(clock, (entry.lastAnimationAt ?? sampledAt) + 1000);
    return deadline < sampledAt + 5000 ? deadline : Infinity;
  }
  function animate() {
    if (animating) return animating;
    if (!started || !online) return Promise.resolve();
    const clock = now();
    const entries = [...visible.values()].filter(entry => entryAnimationDeadline(entry, clock) <= clock);
    const request = preview;
    const animatePreview = request && currentInspector(request.token) && previewAnimationDeadline(request, clock) <= clock;
    for (const entry of entries) entry.lastAnimationAt = clock;
    if (animatePreview) {
      request.lastAnimationAt = clock;
      if (request.previewRetryAt <= clock) request.previewRetryAt = undefined;
    }
    const frame = Promise.all([renderEntries(entries, undefined, undefined, false), animatePreview && renderPreview().catch(report)]);
    animating = frame.finally(() => { animating = undefined; updateAnimationTimer(); });
    return animating;
  }
  function updateAnimationTimer() {
    const clock = now();
    let deadline = Infinity;
    if (started && online && !animating) {
      for (const entry of visible.values()) deadline = Math.min(deadline, entryAnimationDeadline(entry, clock));
      if (preview && currentInspector(preview.token)) deadline = Math.min(deadline, previewAnimationDeadline(preview, clock));
    }
    if (deadline === animationDeadline) return;
    timers.clearTimeout(animationTimer);
    animationTimer = undefined;
    animationDeadline = deadline;
    if (deadline !== Infinity) {
      animationTimer = timers.setTimeout(function onAnimationTimer() {
        animationTimer = undefined;
        animationDeadline = Infinity;
        return animate().catch(report);
      }, Math.max(0, Math.ceil(deadline - clock)));
    }
  }
  function requestArtwork() {
    const entriesByUrl = new Map();
    if (started && online) for (const entry of visible.values()) {
      const url = artworkUrl(entry);
      if (!url) continue;
      if (!entriesByUrl.has(url)) entriesByUrl.set(url, []);
      entriesByUrl.get(url).push(entry);
    }
    if (artwork.cancelExcept) {
      artwork.cancelExcept(...entriesByUrl.keys());
      for (const pendingUrl of artworkRequests.keys()) if (!entriesByUrl.has(pendingUrl)) artworkRequests.delete(pendingUrl);
    }
    for (const [url, entries] of entriesByUrl) {
      const needsArtwork = entry => entry.artUrl !== url || !entry.artImage ||
        (artwork.isFresh ? !artwork.isFresh(url, entry.artImage) : now() - entry.artSampledAt >= 36e5);
      if (artworkRequests.has(url) || artworkRequests.size >= 4 || !entries.some(needsArtwork)) continue;
      const currentRequest = () => started && online && artworkRequests.get(url) === task;
      const task = Promise.resolve().then(() => {
        if (currentRequest()) return artwork.get(url);
      }).then(async image => {
        if (!image || !currentRequest()) return;
        const changed = [];
        for (const entry of visible.values()) {
          if (artworkUrl(entry) !== url) continue;
          if (entry.artUrl !== url || entry.artImage !== image) changed.push(entry);
          else entry.artSampledAt = now();
        }
        await renderEntries(changed, image, url, state.artUrl === url);
        updateAnimationTimer();
      }).catch(report).finally(() => { if (artworkRequests.get(url) === task) artworkRequests.delete(url); });
      artworkRequests.set(url, task);
    }
  }
  function resetPolling() {
    timers.clearTimeout(refreshTimer);
    refreshTimer = undefined;
    commandRefreshPending = false;
    failures = 0;
    retryRevision++;
  }
  function schedulePoll() {
    if (!started || !configured || !visible.size || refreshTimer !== undefined) return;
    const delay = failures ? [3000, 6000, 15000, 30000][Math.min(failures, 4) - 1] : 1500;
    refreshTimer = timers.setTimeout(() => {
      refreshTimer = undefined;
      refresh({ background: true }).catch(report);
    }, delay);
  }
  function savedQueueChanged() {
    if (!started || !configured || !online || !watchesSavedQueue()) return;
    // The pending command check will read the new queue after playback has had time to settle.
    if (commandRefreshPending) return;
    // The save takes the place of the next routine status poll.
    timers.clearTimeout(refreshTimer);
    refreshTimer = undefined;
    refresh({ background: true }).catch(report);
  }
  function refresh({ background = false } = {}) {
    if (!background) resetPolling();
    if (!started || !configured || !visible.size) return Promise.resolve();
    if (refreshing) { refreshAgain = true; return refreshing; }
    refreshing = (async () => {
      do {
        refreshAgain = false;
        const config = configuration;
        const retry = retryRevision;
        const previous = state, wasOnline = online;
        readingNextArtwork = watchesSavedQueue();
        try {
          const next = await client.snapshot({ includeNextArtwork: readingNextArtwork, onSavedQueueChange: savedQueueChanged });
          if (!started || !visible.size) break;
          if (config !== configuration) { refreshAgain = true; continue; }
          state = next; sampledAt = now(); online = true; lastError = '';
          observeTrack(next, previous);
          updateDiagnosticConnection(next);
          diagnostics.recordSuccess('status');
          failures = 0;
          confirmPlayback(next);
        } catch (error) {
          if (!started || !visible.size) break;
          if (config !== configuration) { refreshAgain = true; continue; }
          if (retry === retryRevision) failures = Math.min(failures + 1, 4);
          online = false;
          client.stopSavedQueueWatch?.();
          resetPreviousTracks();
          updateDiagnosticConnection();
          diagnostics.recordError(error, 'status');
          resetPlaybackFeedback();
          const message = error.message ?? t('unavailable');
          if (message !== lastError) streamDeck.logger.warn(t('unavailable'));
          lastError = message;
        } finally { readingNextArtwork = undefined; }
        const entries = [...visible.values()].filter(entry => needsStatusRender(entry, previous, wasOnline));
        if (entries.length) await renderEntries(entries);
        else await renderPreview();
        updateAnimationTimer();
        requestArtwork();
      } while (refreshAgain && started && visible.size);
    })().finally(() => { refreshing = undefined; schedulePoll(); });
    return refreshing;
  }
  function scheduleRefresh() {
    resetPolling();
    if (!started || !visible.size) return;
    commandRefreshPending = true;
    refreshTimer = timers.setTimeout(() => { refresh().catch(report); }, 250);
  }
  async function failed(event, error, token) {
    diagnostics.recordError(error, 'command');
    const entry = visible.get(event.action.id);
    if (entry) invalidate(entry);
    streamDeck.logger.warn('Action ' + suffix(event.action) + ': ' + error.message);
    await event.action.showAlert();
    await sendStatus(token, statusPayload(false, userError(error)));
    await refresh();
  }
  async function perform(event, args, launch = false) {
    const token = inspectorToken(event.action);
    // Capture the pressed key's identity before the first await. Settings or
    // profile events can otherwise rebind an old command to a new selection.
    const originEntry = visible.get(event.action.id), originConfiguration = configuration;
    const transferTarget = args?.[0] === 'transfer' ? args[1] : undefined;
    const pressedAt = now();
    const seekRequest = ['seek', 'seek-to'].includes(args?.[0]) ? {
      snapshot: state, track: seekTrack(state), ageMs: online ? pressedAt - sampledAt : Infinity
    } : undefined;
    const currentSeek = () => started && configuration === originConfiguration &&
      (!originEntry || visible.get(event.action.id) === originEntry) && seekTrack(state) === seekRequest?.track;
    const currentTransfer = () => started && configuration === originConfiguration &&
      visible.get(event.action.id) === originEntry && (!originEntry || originEntry.settings.deviceId === transferTarget);
    let request, rewind, priorRewind;
    try {
      await ready;
      resetPolling();
      if (['play-pause', 'play', 'pause'].includes(args?.[0])) {
        resetPlaybackFeedback();
        request = playbackRequest = {
          before: state?.state, track: state?.title ? trackKey(state) : undefined, accepted: false,
          target: args[0] === 'play' ? 'playing' : args[0] === 'pause' ? 'paused' : undefined,
          entries: [...visible.values()].filter(entry => suffix(entry.action) === 'nowplaying')
        };
        updateAnimationTimer();
        renderEntries(request.entries).catch(report);
      }
      const ordered = event.payload?.isInMultiAction === true;
      if (launch || suffix(event.action) === 'open') await client.open({ ordered });
      else if (args?.[0] === 'transfer') {
        if (!currentTransfer()) throw new LocalizedError('deviceStale');
        await client.transfer(transferTarget, { valid: currentTransfer });
      } else if (['seek', 'seek-to'].includes(args?.[0])) {
        if (!currentSeek()) throw new LocalizedError('seekStale');
        await client.seek(args, { snapshot: seekRequest.snapshot, ageMs: seekRequest.ageMs + Math.max(0, now() - pressedAt), valid: currentSeek });
      } else {
        if (['previous', 'next'].includes(args?.[0]) && observedTrack && previousTracks.length) {
          const origin = observedTrack, requestedAt = now();
          if (sameHistoryTrack(previousRequest?.origin, origin) && previousRequest.expires >= requestedAt) priorRewind = previousRequest;
          if (args[0] === 'previous') {
            rewind = previousRequest = { origin, steps: (priorRewind?.steps ?? 0) + 1, expires: requestedAt + 5_000 };
          } else if (priorRewind) {
            rewind = previousRequest = { ...priorRewind, steps: Math.max(0, priorRewind.steps - 1) };
          } else previousRequest = undefined;
        } else if (['next', 'play-uri'].includes(args?.[0])) previousRequest = undefined;
        await client.run(args, { ordered });
      }
      diagnostics.recordSuccess(launch || suffix(event.action) === 'open' ? 'open' : 'command');
      if (!started) return;
      if (['play-uri', 'transfer'].includes(args?.[0])) resetPreviousTracks();
      if (request && playbackRequest === request) { request.accepted = true; request.until = now() + 5000; }
      const entry = visible.get(event.action.id);
      if (entry) invalidate(entry);
      scheduleRefresh();
    } catch (error) {
      if (rewind && previousRequest === rewind) previousRequest = priorRewind;
      if (request && playbackRequest === request) playbackRequest = undefined;
      if (!started) return;
      await failed(event, error, token);
    }
  }
  async function performInvalid(event, error) { await failed(event, error, inspectorToken(event.action)); }
  async function renderPreview() {
    const request = preview;
    if (!request || !currentInspector(request.token)) return;
    const snapshot = state, config = configuration, connected = online;
    const entry = visible.get(request.token.actionId), clock = now();
    const revision = request.renderRevision = (request.renderRevision ?? 0) + 1;
    let image;
    if (connected) {
      const captionStartedAt = entry?.captionStartedAt ?? request.startedAt;
      const overlays = playbackOverlays(snapshot, request.settings, clock - sampledAt);
      const options = { ...request.settings, ...overlays, elapsedMs: Math.max(0, clock - captionStartedAt) };
      const cover = entry?.artUrl === snapshot.artUrl ? entry.artImage : undefined;
      const title = snapshot.title || t('noTrack'), artists = snapshot.title ? snapshot.artists : '';
      image = await artworkRenderer.render(cover, title, artists, options);
      const captionKey = JSON.stringify([title, artists, captionStartedAt]);
      const scrollWidths = captionKey === request.captionKey ? request.scrollWidths :
        await artworkRenderer.scrollingTextWidths(title, artists, options);
      if (!currentPreview()) return;
      if (captionKey !== request.captionKey) request.lastAnimationAt = clock;
      request.captionKey = captionKey;
      request.captionStartedAt = captionStartedAt;
      request.scrollWidths = scrollWidths;
      request.scrollOffsets = scrollWidths.map(width => scrollOffset(width, options.elapsedMs));
      request.clockFrame = artworkClockFrame(overlays);
    } else {
      request.captionKey = undefined;
      request.scrollWidths = undefined;
    }
    function currentPreview() {
      return request === preview && revision === request.renderRevision && currentInspector(request.token) &&
        snapshot === state && config === configuration && connected === online;
    }
    if (!currentPreview()) return;
    const messageKey = !connected ? 'previewOffline' : !snapshot.title || snapshot.state === 'stopped' ? 'previewNoPlayback' : 'previewLive';
    if (request.image !== image || request.messageKey !== messageKey) {
      try {
        await sendStatus(request.token, { type: 'preview', online: connected, image, messageKey });
      } catch (error) {
        if (connected && currentPreview()) {
          // The frame was measured but never delivered. Retry during the hold.
          request.previewRetryAt = now() + 100;
          updateAnimationTimer();
        }
        throw error;
      }
    }
    if (currentPreview()) {
      request.image = image;
      request.messageKey = messageKey;
      if (request.previewRetryAt !== undefined) {
        request.previewRetryAt = undefined;
        updateAnimationTimer();
      }
    }
  }
  async function previewRequest(event) {
    if (suffix(event.action) !== 'nowplaying') return;
    const token = inspectorToken(event.action, event.payload.requestId, 'preview');
    if (!token) return;
    // Preview settings are allowlisted and never persisted or applied to keys.
    preview = { token, settings: artworkSettings(event.payload.settings ?? visible.get(event.action.id)?.settings), startedAt: now() };
    updateAnimationTimer();
    await renderPreview().finally(updateAnimationTimer);
  }
  async function diagnosticRequest(event) {
    const token = inspectorToken(event.action, event.payload.requestId, 'diagnostics');
    if (!token) return;
    await ready;
    let detected = null, upstreamVersion;
    const config = configuration;
    try {
      if (client.executable) { await client.executable(); detected = true; }
      // --version is handled by Spotifast before startup. Only this explicit
      // local diagnostic request invokes it; polling and previews never do.
      if (detected) { try { upstreamVersion = await client.run(['--version']); } catch {} }
    } catch (error) { detected = false; diagnostics.recordError(error, 'inspector'); }
    if (config !== configuration) return;
    const report = diagnostics.snapshot({
      pluginVersion: streamDeck.info.plugin?.version, hostVersion: streamDeck.info.application.version,
      upstreamVersion, detected, pathMode: client.customPath ? 'custom' : 'automatic',
      online: diagnosticOnline, hasPlayback: diagnosticHasPlayback
    });
    await sendStatus(token, { type: 'diagnostics', report });
  }
  async function inspectorRequest(event) {
    if (event.payload?.type === 'preview') return previewRequest(event);
    if (event.payload?.type === 'diagnostics') return diagnosticRequest(event);
    if (!['open', 'status', 'devices'].includes(event.payload?.type)) return;
    const listingDevices = event.payload.type === 'devices';
    const token = inspectorToken(event.action, event.payload.requestId, listingDevices ? 'devices' : 'status');
    if (!token) return;
    let config;
    const currentDeviceInspector = () => started && currentInspector(token);
    const currentDevices = () => config === configuration && currentDeviceInspector();
    try {
      await ready;
      resetPolling();
      config = configuration;
      if (listingDevices) {
        if (!currentDevices()) return;
        const devices = await client.devices({ valid: currentDevices });
        if (!currentDevices()) throw new LocalizedError('deviceStale');
        await sendStatus(token, { type: 'devices', devices, messageKey: devices.length ? 'devicesRefreshed' : 'devicesEmpty' });
        return;
      }
      if (event.payload.type === 'open') await client.open();
      let snapshot;
      do { config = configuration; snapshot = await client.snapshot(); } while (config !== configuration && currentInspector(token));
      if (config === configuration) updateDiagnosticConnection(snapshot);
      diagnostics.recordSuccess('inspector');
      await sendStatus(token, statusPayload(true, snapshot.title ? 'nowPlaying' : 'connected', snapshot.title, snapshot.device));
      if (event.payload.type === 'open') await refresh();
    } catch (error) {
      if (listingDevices && !currentDeviceInspector()) return;
      if (!listingDevices && config === configuration) updateDiagnosticConnection();
      const cancelled = listingDevices && config !== configuration;
      const messageKey = cancelled ? 'deviceStale' : userError(error);
      if (!cancelled) diagnostics.recordError(error, 'inspector');
      await sendStatus(token, listingDevices ? { type: 'devices', devices: [], messageKey, failed: true } : statusPayload(false, messageKey));
    }
    finally { if (!refreshing) schedulePoll(); }
  }
  streamDeck.ui.onDidAppear(() => { uiSession++; uiRevisions.clear(); preview = undefined; updateAnimationTimer(); });
  streamDeck.ui.onDidDisappear(() => {
    // SDK 3 updates ui.action before invoking this listener and retains it for
    // late unrelated or overlapping disappearance events. Only a true close
    // ends the current session; every appearance still starts a fresh one.
    if (!streamDeck.ui.action) { uiSession++; uiRevisions.clear(); preview = undefined; updateAnimationTimer(); }
  });
  streamDeck.actions.onWillAppear(event => {
    const settings = event.payload.settings ?? {};
    const artworkEnabled = transportArtworkEnabled(event.action, settings);
    visible.set(event.action.id, { action: event.action, settings, transportArtworkEnabled: artworkEnabled });
    // A pending read will render the new entry but may not have asked for the queue.
    if (readingNextArtwork === undefined || (artworkEnabled && suffix(event.action) === 'next' && !readingNextArtwork)) {
      refresh().catch(report);
    }
  });
  streamDeck.actions.onWillDisappear(event => {
    const entry = visible.get(event.action.id); if (entry) invalidate(entry);
    if (entry) clearPlaybackFeedback(entry);
    visible.delete(event.action.id);
    if (suffix(event.action) === 'next' && !watchesSavedQueue()) {
      if (readingNextArtwork) readingNextArtwork = false;
      client.stopSavedQueueWatch?.();
    }
    requestArtwork();
    if (!visible.size) { resetPolling(); resetPreviousTracks(); }
    updateAnimationTimer();
  });
  streamDeck.settings.onDidReceiveSettings(event => {
    const entry = visible.get(event.action.id);
    if (!entry) return;
    const next = event.payload.settings ?? {};
    const enabled = transportArtworkEnabled(entry.action, next);
    const transportArtworkChanged = Boolean(entry.transportArtworkEnabled) !== enabled;
    const visual = settings => Object.values(artworkSettings(settings));
    const changed = (suffix(entry.action) === 'nowplaying' && visual(entry.settings).some((value, index) => value !== visual(next)[index])) ||
      (suffix(entry.action) === 'setvolume' && absoluteVolume(entry.settings) !== absoluteVolume(next)) ||
      (['seekback', 'seekforward'].includes(suffix(entry.action)) && seekSeconds(entry.settings) !== seekSeconds(next)) ||
      (suffix(entry.action) === 'playlist' && spotifyLinks.shortcutName(entry.settings.displayName) !== spotifyLinks.shortcutName(next.displayName));
    entry.settings = next;
    entry.transportArtworkEnabled = enabled;
    if (transportArtworkChanged) {
      invalidate(entry);
      if (!watchesSavedQueue()) client.stopSavedQueueWatch?.();
      refresh().catch(report);
      return;
    }
    if (!changed) return;
    invalidate(entry);
    updateAnimationTimer();
    render(entry).then(renderPreview).finally(updateAnimationTimer).catch(report);
  });
  streamDeck.settings.onDidReceiveGlobalSettings(event => { configure(event.settings); refresh().catch(report); });
  streamDeck.actions.onKeyDown(event => {
    // Offline keys display Open Spotifast, regardless of their usual action.
    // Honor that label before validating playlist settings; macros keep their commands.
    if (!online && !event.payload.isInMultiAction) {
      perform(event, undefined, true).catch(report);
      return;
    }
    try {
      const args = commandFor(suffix(event.action), event.payload.settings, undefined, event.payload.isInMultiAction ? event.payload.userDesiredState : undefined);
      perform(event, args).catch(report);
    } catch (error) { performInvalid(event, error).catch(report); }
  });
  streamDeck.actions.onDialRotate(event => {
    if (event.payload.ticks === 0) return;
    try {
      const ticks = event.payload.ticks;
      if (!Number.isInteger(ticks)) throw new Error('Invalid dial rotation');
      if (suffix(event.action) === 'multimedia') {
        if (Math.abs(ticks) > 32) throw new LocalizedError('commandQueueBusy');
        const command = ticks < 0 ? ['previous'] : ['next'];
        for (let index = 0; index < Math.abs(ticks); index++) perform(event, command).catch(report);
      } else perform(event, commandFor('volume', event.payload.settings, ticks)).catch(report);
    }
    catch (error) { performInvalid(event, error).catch(report); }
  });
  streamDeck.actions.onDialDown(event => perform(event, suffix(event.action) === 'multimedia' ? ['play-pause'] : ['mute']).catch(report));
  streamDeck.actions.onTouchTap(event => {
    if (suffix(event.action) !== 'multimedia') { perform(event, ['play-pause']).catch(report); return; }
    const [x, y] = event.payload.tapPos ?? [];
    const command = Number.isFinite(x) && Number.isFinite(y) && y >= 55
      ? x >= 32 && x < 60 ? ['shuffle']
        : x >= 61 && x < 90 ? ['previous']
          : x >= 90 && x < 120 ? ['play-pause']
            : x >= 121 && x < 153 ? ['next'] : ['play-pause']
      : ['play-pause'];
    perform(event, command).catch(report);
  });
  streamDeck.ui.onSendToPlugin(event => { inspectorRequest(event).catch(report); });
  streamDeck.system.onSystemDidWakeUp(() => {
    resetPolling();
    resetPreviousTracks();
    client.configure(client.customPath);
    configuration++;
    updateDiagnosticConnection();
    resetPlaybackFeedback();
    for (const entry of visible.values()) resetRenderedEntry(entry);
    updateAnimationTimer();
    refresh().catch(report);
  });
  return {
    client, visible, artworkRequests, configure, render, refresh, animate, perform, performInvalid, inspectorRequest,
    async start() {
      await streamDeck.connect();
      started = true;
      configure(await streamDeck.settings.getGlobalSettings());
      streamDeck.logger.info(t('started', { count: actions.length }));
      await refresh();
    },
    stop() { started = false; preview = undefined; client.stopSavedQueueWatch?.(); requestArtwork(); resetPolling(); resetPlaybackFeedback(); resetPreviousTracks(); updateAnimationTimer(); }
  };
}
