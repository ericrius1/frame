'use strict';
// Screenshots: grab the selected display at native resolution and crop the region.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { desktopCapturer, nativeImage } = require('electron');
const { physicalCrop } = require('./geometry');
const { newCaptureName } = require('./captureFiles');

function physicalSize(display) {
  return {
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor)
  };
}

async function screenSource(display, thumbnailSize) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
  const source = sources.find((s) => s.display_id === String(display.id)) || (sources.length === 1 ? sources[0] : null);
  if (!source) {
    const error = new Error('The selected display is no longer available. Select an area again.');
    error.kind = 'unavailableDisplay';
    throw error;
  }
  return source;
}

/** Downscaled card preview, kept on disk so windows can load it by URL. */
function writeThumbnail(image, thumbsDir, maxDimension = 960) {
  const size = image.getSize();
  const scale = Math.min(1, maxDimension / Math.max(size.width, size.height, 1));
  const thumb = scale < 1
    ? image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'best' })
    : image;
  fs.mkdirSync(thumbsDir, { recursive: true });
  const file = path.join(thumbsDir, `${crypto.randomUUID()}.png`);
  fs.writeFileSync(file, thumb.toPNG());
  return file;
}

async function screenshot(region, capturesDir, thumbsDir) {
  const { display, rect } = region;
  const source = await screenSource(display, physicalSize(display));
  const full = source.thumbnail;
  if (full.isEmpty()) throw new Error('Windows returned an empty screen image. Please try again.');
  const crop = physicalCrop(rect, display.bounds, full.getSize());
  const image = full.crop(crop);
  const png = image.toPNG();
  if (!png.length) throw new Error('The screenshot could not be saved. Please try again.');
  fs.mkdirSync(capturesDir, { recursive: true });
  const file = path.join(capturesDir, newCaptureName('screenshot'));
  const staged = `${file}.partial`;
  fs.writeFileSync(staged, png);
  fs.renameSync(staged, file);
  return {
    kind: 'screenshot',
    path: file,
    thumbnail: writeThumbnail(image, thumbsDir),
    pixelSize: { width: crop.width, height: crop.height },
    duration: null
  };
}

function thumbnailFromFile(file, thumbsDir) {
  const image = nativeImage.createFromPath(file);
  if (image.isEmpty()) return null;
  return writeThumbnail(image, thumbsDir);
}

module.exports = { screenshot, screenSource, physicalSize, writeThumbnail, thumbnailFromFile };
