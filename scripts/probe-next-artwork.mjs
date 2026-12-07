import { open } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { ArtworkCache, isArtworkUrl } from '../src/core.mjs';

// Read the installed Windows player's saved queue and exercise the plugin's
// existing image pipeline. A saved queue can lag behind actual playback.
const localAppData = process.env.LOCALAPPDATA;
if (process.platform !== 'win32' || !localAppData) {
  console.error('This probe requires the installed Windows version of Spotifast.');
  process.exit(1);
}

const sessionPath = path.join(localAppData, 'paolino', 'spotifast', 'data', 'session.json');
try {
  const file = await open(sessionPath);
  let session, mtime;
  try {
    session = JSON.parse(await file.readFile('utf8'));
    ({ mtime } = await file.stat());
  } finally {
    await file.close();
  }

  const queue = Array.isArray(session.last_queue_rows) ? session.last_queue_rows : [];
  const first = queue[0];
  const images = first?.type === 'episode' ? first.images : first?.album?.images;
  const url = images?.find(image => isArtworkUrl(image?.url))?.url;
  const artwork = url && await new ArtworkCache().get(url);
  const metadata = artwork && await sharp(Buffer.from(artwork.split(',')[1], 'base64')).metadata();

  console.log(JSON.stringify({
    savedAt: mtime.toISOString(),
    savedQueuePanelOpen: session.queue_open === true,
    savedQueueLength: queue.length,
    firstItemType: first?.type ?? null,
    hasArtworkUrl: Boolean(url),
    renderedArtwork: metadata ? { width: metadata.width, height: metadata.height, format: metadata.format } : null
  }, null, 2));
  if (!metadata) process.exitCode = 2;
} catch (error) {
  console.error('Could not read or process the saved Spotifast queue.', error.code ?? error.name);
  process.exitCode = 1;
}
