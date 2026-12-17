'use strict';
// Pure geometry shared by the main process and tests. All rects are
// {x, y, width, height} in Electron DIP coordinates with a top-left origin.

const PreviewStackLayout = {
  cardSize: { width: 318, height: 278 },
  gap: 12,
  margin: 22,
  // Transparent room around the cards so their CSS shadows are not clipped.
  shadowPad: 14,

  documentHeight(count) {
    if (count <= 0) return 0;
    return count * this.cardSize.height + (count - 1) * this.gap;
  },

  /** Window frame for a display's shelf. Newest card is nearest the bottom corner. */
  panelFrame(workArea, count, side = 'left') {
    const visibleWidth = Math.max(0, workArea.width);
    const visibleHeight = Math.max(0, workArea.height);
    const width = Math.min(this.cardSize.width, Math.max(0, visibleWidth - 2 * this.margin));
    const height = Math.min(this.documentHeight(count), Math.max(0, visibleHeight - 2 * this.margin));
    const inset = Math.min(this.margin, visibleWidth / 2);
    const x = side === 'right'
      ? workArea.x + visibleWidth - inset - width
      : workArea.x + inset;
    const y = workArea.y + visibleHeight - Math.min(this.margin, visibleHeight / 2) - height;
    const pad = this.shadowPad;
    return {
      content: { x, y, width, height },
      window: {
        x: Math.round(x - pad), y: Math.round(y - pad),
        width: Math.round(width + 2 * pad), height: Math.round(height + 2 * pad)
      }
    };
  }
};

function normalizeSide(value) {
  return value === 'right' ? 'right' : 'left';
}

function evenPixelDimension(value) {
  return Math.max(2, Math.floor(Math.round(value) / 2) * 2);
}

/** H.264's broadly compatible 4K envelope; keeps aspect ratio on very large areas. */
function recordingPixelSize(native) {
  const scale = Math.min(1, 4096 / Math.max(1, native.width), 2304 / Math.max(1, native.height));
  return {
    width: evenPixelDimension(native.width * scale),
    height: evenPixelDimension(native.height * scale)
  };
}

/** Map a display-local DIP rect to pixels in an image of `imageSize` covering `displayBounds`. */
function physicalCrop(rect, displayBounds, imageSize) {
  const sx = imageSize.width / Math.max(1, displayBounds.width);
  const sy = imageSize.height / Math.max(1, displayBounds.height);
  const x = Math.max(0, Math.min(imageSize.width - 1, Math.round(rect.x * sx)));
  const y = Math.max(0, Math.min(imageSize.height - 1, Math.round(rect.y * sy)));
  const right = Math.max(x + 1, Math.min(imageSize.width, Math.round((rect.x + rect.width) * sx)));
  const bottom = Math.max(y + 1, Math.min(imageSize.height, Math.round((rect.y + rect.height) * sy)));
  return { x, y, width: right - x, height: bottom - y };
}

/** Recording controls sit below the selection, or above it when there is no room. */
function controlPanelFrame(regionGlobal, workArea, size) {
  const visible = {
    x: workArea.x + 14, y: workArea.y + 14,
    width: Math.max(0, workArea.width - 28), height: Math.max(0, workArea.height - 28)
  };
  const below = regionGlobal.y + regionGlobal.height + 14;
  let y;
  if (below + size.height <= visible.y + visible.height) y = below;
  else y = Math.max(visible.y, Math.min(regionGlobal.y - 14 - size.height, visible.y + visible.height - size.height));
  const midX = regionGlobal.x + regionGlobal.width / 2;
  const x = Math.min(Math.max(midX - size.width / 2, visible.x), visible.x + visible.width - size.width);
  return { x: Math.round(x), y: Math.round(y), width: size.width, height: size.height };
}

/** Initial size of the video preview window, mirroring the Mac layout rules. */
function previewWindowFrame(pixelSize, workArea) {
  const aspect = pixelSize.width > 0 && pixelSize.height > 0 ? pixelSize.width / pixelSize.height : 16 / 9;
  const chromeHeight = 236;
  const maxWidth = Math.min(Math.max(640, workArea.width * 0.68), 1040);
  const maxHeight = Math.min(Math.max(500, workArea.height * 0.76), 800);
  const availableVideoHeight = Math.max(240, maxHeight - chromeHeight);
  const availableVideoWidth = Math.max(480, maxWidth - 36);
  let videoWidth = availableVideoWidth;
  let videoHeight = videoWidth / Math.max(0.25, aspect);
  if (videoHeight > availableVideoHeight) {
    videoHeight = availableVideoHeight;
    videoWidth = videoHeight * aspect;
  }
  const width = Math.round(Math.min(maxWidth, Math.max(680, videoWidth + 36)));
  const height = Math.round(Math.min(maxHeight, Math.max(500, videoHeight + chromeHeight)));
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width, height
  };
}

function inflate(rect, amount) {
  return { x: rect.x - amount, y: rect.y - amount, width: rect.width + 2 * amount, height: rect.height + 2 * amount };
}

module.exports = {
  PreviewStackLayout, normalizeSide, evenPixelDimension, recordingPixelSize, physicalCrop,
  controlPanelFrame, previewWindowFrame, inflate
};
