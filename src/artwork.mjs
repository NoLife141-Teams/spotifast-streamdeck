import opentype from 'opentype.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const SIZE = 72;
const TEXT_WIDTH = 60;
const SCROLL_HOLD_MS = 1800;
const scrollDistance = width => Number.isFinite(width) ? Math.max(0, width - TEXT_WIDTH) : 0;
const scrollTravel = distance => Math.max(1200, distance / 12 * 1000);
const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[char]));
const normalized = value => String(value ?? '').normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/\s+/g, ' ').trim();
async function loadSystemFonts() {
  const directory = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
  const load = async name => {
    const bytes = await readFile(path.join(directory, name));
    return opentype.parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  };
  const [regular, bold] = await Promise.all([load('arial.ttf'), load('arialbd.ttf')]);
  return { regular, bold };
}
function supported(font, text) {
  return !!font && Array.from(text).every(char => font.charToGlyphIndex(char) !== 0);
}
function widthOf(text, size, font) {
  if (!text) return 0;
  if (supported(font, text)) {
    // Shape once: the returned pen position includes kerning/ligatures, while
    // the outline also accounts for ink extending beyond the advance width.
    const outline = new opentype.Path();
    const advance = font.forEachGlyph(text, 0, 0, size, undefined, (glyph, x, y, fontSize, options) => {
      const path = glyph.getPath(x, y, fontSize, options, font);
      if (!(options.drawSVG || options.drawLayers) || !path._layers?.length) outline.extend(path);
    });
    const box = outline.getBoundingBox();
    return Math.max(advance, box.x2 - box.x1);
  }
  let width = 0;
  for (const { segment } of segments.segment(text)) width += supported(font, segment) ? font.getAdvanceWidth(segment, size) : 2 * size;
  return width;
}
function sizedLine(text, font, { maxSize = 10, minSize = 8.5, maxWidth = TEXT_WIDTH } = {}) {
  let size = maxSize, width = widthOf(text, size, font);
  while (size > minSize && width > maxWidth) {
    size = Math.max(minSize, size - 0.5);
    width = widthOf(text, size, font);
  }
  return { text, size, width };
}
export function fitCaption(value, font, sizes = {}) {
  const original = normalized(value), maxWidth = sizes.maxWidth ?? TEXT_WIDTH;
  const line = sizedLine(original, font, sizes);
  if (line.width <= maxWidth) return line;
  const { size } = line;
  const chars = Array.from(segments.segment(original), ({ segment }) => segment);
  let best = { text: '…', size, width: widthOf('…', size, font) };
  if (best.width > maxWidth) return { text: '', size, width: 0 };
  // Reshape each candidate, including its ellipsis, rather than adding glyph
  // widths independently (which would lose kerning and contextual shaping).
  // Binary search bounds the number of probes even for huge metadata fields.
  let low = 0, high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const text = chars.slice(0, middle).join('').trimEnd() + '…';
    const width = widthOf(text, size, font);
    if (width <= maxWidth) {
      low = middle;
      best = { text, size, width };
    } else high = middle - 1;
  }
  return best;
}
// Hold both ends, then ease back along the same line without a wraparound jump.
export function scrollOffset(width, elapsedMs = 0) {
  const distance = scrollDistance(width);
  if (!distance) return 0;
  const hold = SCROLL_HOLD_MS, travel = scrollTravel(distance);
  const phase = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0) % (2 * (hold + travel));
  const ease = progress => (1 - Math.cos(Math.PI * progress)) / 2;
  let progress = 0;
  if (phase > hold && phase < hold + travel) progress = ease((phase - hold) / travel);
  else if (phase >= hold + travel && phase <= 2 * hold + travel) progress = 1;
  else if (phase > 2 * hold + travel) progress = 1 - ease((phase - 2 * hold - travel) / travel);
  return Math.round(distance * progress * 100) / 100;
}
// Find the first lane tick whose visible value differs in a monotonic frame sequence.
export function firstChangedFrame(first, last, period, changed) {
  if (changed(first)) return first;
  let low = 1, high = Math.max(0, Math.ceil((last - first) / period));
  if (!high || !changed(first + high * period)) return Infinity;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (changed(first + middle * period)) high = middle;
    else low = middle + 1;
  }
  return first + low * period;
}
export function nextScrollFrame(width, first, period, previousOffset) {
  const distance = scrollDistance(width);
  if (Math.round(distance * 100) === 0) return Infinity;
  const halfCycle = SCROLL_HOLD_MS + scrollTravel(distance), phase = first % (2 * halfCycle);
  const changed = elapsed => scrollOffset(width, elapsed) !== previousOffset;
  // Each turning point is followed by a hold, so the next lane tick still
  // samples the extremum. At most two legs can have the same initial offset.
  const turn = first - phase + (phase < halfCycle ? halfCycle : 2 * halfCycle);
  const nextFrame = firstChangedFrame(first, turn, period, changed);
  if (nextFrame !== Infinity) return nextFrame;
  const nextLeg = first + Math.ceil((turn - first) / period) * period;
  return firstChangedFrame(nextLeg, turn + halfCycle, period, changed);
}
export function formatRemaining(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '';
  const seconds = Math.ceil(milliseconds / 1000), minutes = Math.floor(seconds / 60);
  const pad = value => String(value).padStart(2, '0');
  return '-' + (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : minutes) + ':' + pad(seconds % 60);
}
export function formatElapsed(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '';
  const seconds = Math.floor(milliseconds / 1000), minutes = Math.floor(seconds / 60);
  const pad = value => String(value).padStart(2, '0');
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : minutes) + ':' + pad(seconds % 60);
}
function progressWidth(progress) {
  if (!Number.isFinite(progress)) return undefined;
  // Quantize the visible width, so imperceptible ratio changes reuse the image.
  return Math.round(Math.max(0, Math.min(1, progress)) * SIZE * 100) / 100;
}
export function artworkClockFrame({ remainingMs, positionMs, progress }) {
  return [formatRemaining(remainingMs), formatElapsed(positionMs), progressWidth(progress)];
}
function prepareLine(value, font, sizes, scrollText = false) {
  const line = scrollText ? sizedLine(normalized(value), font, sizes) : fitCaption(value, font, sizes);
  if (supported(font, line.text) && line.text) {
    const outline = font.getPath(line.text, 0, 0, line.size), box = outline.getBoundingBox();
    return { ...line, left: box.x1, inkWidth: box.x2 - box.x1, path: outline.toPathData(2) };
  }
  return { ...line, left: 0, inkWidth: line.width };
}
function prepareCaption(title, artists, fonts, options) {
  const compact = options.captionLayout === 'compact';
  const layout = { title: normalized(title), artists: normalized(artists), showText: options.showText !== false, compact };
  if (!layout.showText) return layout;
  if (compact) {
    layout.combined = prepareLine([layout.title, layout.artists].filter(Boolean).join(' • '), fonts.bold, { maxSize: 10, minSize: 9 }, options.scrollText);
  } else {
    layout.track = prepareLine(layout.title, fonts.bold, { maxSize: 10, minSize: 9 }, options.scrollText);
    layout.artist = prepareLine(layout.artists, fonts.regular, { maxSize: 9, minSize: 8.5 }, options.scrollText);
  }
  return layout;
}
function drawLine(line, baseline, fill, offset = 0, center = SIZE / 2) {
  if (!line.text) return '';
  const x = line.width > TEXT_WIDTH ? 6 - line.left - offset : center - line.inkWidth / 2 - line.left;
  const glyphs = line.path ? '<path fill="' + fill + '" d="' + line.path + '"/>' :
    '<text x="0" y="0" font-family="Arial,sans-serif" font-size="' + line.size + '" textLength="' + line.width + '" lengthAdjust="spacingAndGlyphs" fill="' + fill + '">' + xml(line.text) + '</text>';
  return '<g transform="translate(' + x + ' ' + baseline + ')">' + glyphs + '</g>';
}
function prepareRemaining(remaining, font) {
  let time = prepareLine(remaining, font, { maxSize: 9, minSize: 8.5, maxWidth: TEXT_WIDTH });
  // Keep every digit even if system fonts are unavailable or the track lasts hours.
  if (time.text !== remaining) {
    const width = Math.min(TEXT_WIDTH, remaining.length * 5.5);
    time = { text: remaining, size: 8.5, width, inkWidth: width, left: 0 };
  }
  return time;
}
function drawTimer(id, time, baseline, center) {
  return '<g id="' + id + '"><g stroke="#000" stroke-width="1.2" stroke-linejoin="round">' + drawLine(time, baseline, '#000', 0, center) + '</g>' + drawLine(time, baseline, '#fff', 0, center) + '</g>';
}
const isCoverImage = cover => /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\r\n]+$/.test(cover || '');
const coverLayer = cover => '<image x="0" y="0" width="72" height="72" preserveAspectRatio="xMidYMid slice" xlink:href="' + cover + '"/>';
const svgKey = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="144" height="144" viewBox="0 0 72 72">';
const svgData = svg => 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');

export function transportArtwork(cover, direction) {
  if (!isCoverImage(cover)) return;
  const mirror = direction === 'previous' ? ' transform="translate(72 0) scale(-1 1)"' : '';
  const arrow = 'M19.5 21.5L44.5 36L19.5 50.5Z M49.5 20.5H52.5V51.5H49.5Z';
  // The flat green matches the default key icons. Shade only the area behind
  // the arrow so light artwork still shows through around the control.
  const shade = '<defs><radialGradient id="transportShade"><stop stop-color="#151d12" stop-opacity=".54"/>' +
    '<stop offset=".32" stop-color="#151d12" stop-opacity=".43"/><stop offset=".64" stop-color="#151d12" stop-opacity=".22"/>' +
    '<stop offset="1" stop-color="#151d12" stop-opacity="0"/>' +
    '</radialGradient></defs><circle cx="36" cy="36" r="31" fill="url(#transportShade)"/>';
  return svgData(svgKey + coverLayer(cover) + shade + '<path' + mirror + ' d="' + arrow + '" fill="#a3e635"/></svg>');
}

function renderCaption(cover, layout, fonts, { elapsedMs = 0, remainingMs, positionMs, progress, playbackFeedback, feedbackOpacity = 1 } = {}, prepared = {}) {
  const feedback = ['playing', 'paused'].includes(playbackFeedback);
  const opacity = Math.round(Math.max(0, Math.min(1, Number.isFinite(feedbackOpacity) ? feedbackOpacity : 1)) * 100) / 100;
  const remaining = formatRemaining(remainingMs);
  const position = formatElapsed(positionMs), width = progressWidth(progress);
  const time = prepared.time ?? prepareRemaining(remaining, fonts.bold);
  const positionTime = position ? prepared.positionTime ?? prepareRemaining(position, fonts.bold) : undefined;
  const timerBaseline = width === undefined ? 12 : 15;
  const image = (prepared.validCover ?? isCoverImage(cover)) ? coverLayer(cover) : '';
  const textTop = layout.compact ? 56 : 48;
  const caption = !layout.showText ? '' : layout.compact ? drawLine(layout.combined, 66, '#fff', scrollOffset(layout.combined.width, elapsedMs)) :
    '<g clip-path="url(#track)">' + drawLine(layout.track, 58, '#fff', scrollOffset(layout.track.width, elapsedMs)) +
    '</g><g clip-path="url(#artist)">' + drawLine(layout.artist, 69, '#dedede', scrollOffset(layout.artist.width, elapsedMs)) + '</g>';
  return svgKey +
    '<title>' + xml(layout.title) + '</title><desc>' + xml(layout.artists) + '</desc>' +
    '<defs><linearGradient id="captionShade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset=".5" stop-color="#000" stop-opacity=".5"/><stop offset="1" stop-color="#000" stop-opacity=".88"/></linearGradient>' +
    '<clipPath id="caption"><rect x="6" y="' + textTop + '" width="60" height="' + (72 - textTop) + '"/></clipPath><clipPath id="track"><rect x="6" y="48" width="60" height="13"/></clipPath><clipPath id="artist"><rect x="6" y="60" width="60" height="12"/></clipPath></defs>' +
    '<rect width="72" height="72" fill="#202020"/>' + image +
    (width !== undefined ? '<g id="playback-progress"><rect x="0" y="0" width="72" height="3" fill="#000" fill-opacity=".6"/><rect x="0" y="0" width="' + width + '" height="3" fill="#1ed760"/></g>' : '') +
    (feedback && opacity > 0 ? '<g id="playback-feedback" opacity="' + opacity + '"><rect x="20" y="20" width="32" height="32" rx="7" fill="#000" fill-opacity=".84"/>' +
      (playbackFeedback === 'paused' ? '<path id="playback-pause" d="M28 27h6v18h-6z M38 27h6v18h-6z" fill="#fff"/>' : '<path id="playback-play" d="M31 26l14 10-14 10z" fill="#fff"/>') + '</g>' : '') +
    (position ? drawTimer('elapsed-time', positionTime, timerBaseline, 4 + positionTime.inkWidth / 2) : '') +
    (remaining ? drawTimer('remaining-time', time, timerBaseline + (position ? 12 : 0), 68 - time.inkWidth / 2) : '') +
    (layout.showText ? '<rect y="' + (textTop - 2) + '" width="72" height="' + (74 - textTop) + '" fill="url(#captionShade)"/>' +
    '<g clip-path="url(#caption)"><g stroke="#000" stroke-width=".35" stroke-linejoin="round">' + caption + '</g></g>' : '') + '</svg>';
}
export function captionSvg(cover, title, artists, fonts = {}, options = {}) {
  return renderCaption(cover, prepareCaption(title, artists, fonts, options), fonts, options);
}
export class ArtworkRenderer {
  fonts;
  fallback;
  cache = new Map();
  layouts = new Map();
  covers = new Map();
  counters = new Map();
  nextCoverId = 0;
  constructor({ loadFonts = loadSystemFonts, fallbackPath = path.join(process.cwd(), 'imgs', 'music.png') } = {}) {
    this.fonts = Promise.resolve().then(loadFonts).catch(() => ({}));
    this.fallbackPath = fallbackPath;
  }
  async layoutFor(title, artists, options = {}) {
    const fonts = await this.fonts;
    const layoutKey = JSON.stringify([title, artists, options.showText !== false, options.scrollText === true, options.captionLayout === 'compact']);
    let layout = this.layouts.get(layoutKey);
    if (!layout) {
      layout = prepareCaption(title, artists, fonts, options);
      this.layouts.set(layoutKey, layout);
      while (this.layouts.size > 8) this.layouts.delete(this.layouts.keys().next().value);
    }
    return { fonts, layoutKey, layout };
  }
  async scrollingTextWidths(title, artists, options = {}) {
    if (options.showText === false || options.scrollText !== true) return [];
    const { layout } = await this.layoutFor(title, artists, options);
    const widths = layout.compact ? [layout.combined.width] : [layout.track.width, layout.artist.width];
    return widths.filter(width => width > TEXT_WIDTH);
  }
  async hasScrollingText(title, artists, options = {}) {
    return (await this.scrollingTextWidths(title, artists, options)).length > 0;
  }
  async render(cover, title, artists, options = {}) {
    if (!cover) {
      this.fallback ??= readFile(this.fallbackPath).then(bytes => 'data:image/png;base64,' + bytes.toString('base64')).catch(() => '');
      cover = await this.fallback;
    }
    const { fonts, layoutKey, layout } = await this.layoutFor(title, artists, options);
    let preparedCover = this.covers.get(cover);
    if (!preparedCover) {
      preparedCover = { id: ++this.nextCoverId, validCover: isCoverImage(cover) };
      this.covers.set(cover, preparedCover);
      while (this.covers.size > 8) this.covers.delete(this.covers.keys().next().value);
    }
    const [remaining, position, width] = artworkClockFrame(options);
    const key = JSON.stringify([preparedCover.id, layoutKey, layout.showText ? scrollOffset((layout.combined ?? layout.track).width, options.elapsedMs) : 0, layout.showText && !layout.compact ? scrollOffset(layout.artist.width, options.elapsedMs) : 0, remaining, options.playbackFeedback, Math.round((options.feedbackOpacity ?? 1) * 100) / 100, position, width]);
    if (this.cache.has(key)) return this.cache.get(key);
    const counterFor = value => {
      let time = this.counters.get(value);
      if (!time) {
        time = prepareRemaining(value, fonts.bold);
        this.counters.set(value, time);
        while (this.counters.size > 64) this.counters.delete(this.counters.keys().next().value);
      }
      return time;
    };
    const time = counterFor(remaining), positionTime = position ? counterFor(position) : undefined;
    const svg = renderCaption(cover, layout, fonts, options, { ...preparedCover, time, positionTime });
    const image = svgData(svg);
    this.cache.set(key, image);
    while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value);
    return image;
  }
}
