'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PreviewStackLayout, normalizeSide, recordingPixelSize, physicalCrop, controlPanelFrame, previewWindowFrame
} = require('../src/main/geometry');

const workArea = { x: 0, y: 0, width: 2560, height: 1392 };

test('stack height grows by one card and one gap per capture', () => {
  assert.equal(PreviewStackLayout.documentHeight(0), 0);
  assert.equal(PreviewStackLayout.documentHeight(1), 278);
  assert.equal(PreviewStackLayout.documentHeight(3), 3 * 278 + 2 * 12);
});

test('left side stacks in the bottom-left corner', () => {
  const { content, window } = PreviewStackLayout.panelFrame(workArea, 1, 'left');
  assert.deepEqual(content, { x: 22, y: 1392 - 22 - 278, width: 318, height: 278 });
  assert.deepEqual(window, { x: 8, y: 1392 - 22 - 278 - 14, width: 346, height: 306 });
});

test('right side stacks in the bottom-right corner', () => {
  const { content } = PreviewStackLayout.panelFrame(workArea, 2, 'right');
  assert.equal(content.x, 2560 - 22 - 318);
  assert.equal(content.x + content.width, 2560 - 22);
  assert.equal(content.y + content.height, 1392 - 22);
  assert.equal(content.height, 2 * 278 + 12);
});

test('right side follows a display that is not at the origin', () => {
  const second = { x: -1920, y: 200, width: 1920, height: 1040 };
  const left = PreviewStackLayout.panelFrame(second, 1, 'left').content;
  const right = PreviewStackLayout.panelFrame(second, 1, 'right').content;
  assert.equal(left.x, -1920 + 22);
  assert.equal(right.x, -22 - 318);
  assert.equal(left.y, right.y);
});

test('a tall stack is capped to the visible height so it scrolls', () => {
  const { content } = PreviewStackLayout.panelFrame(workArea, 20, 'left');
  assert.equal(content.height, 1392 - 44);
  assert.equal(content.y, 22);
});

test('unknown sides fall back to left', () => {
  assert.equal(normalizeSide('right'), 'right');
  assert.equal(normalizeSide('left'), 'left');
  assert.equal(normalizeSide(undefined), 'left');
  assert.equal(normalizeSide('top'), 'left');
});

test('recordings fit the 4096 x 2304 envelope with even sizes', () => {
  assert.deepEqual(recordingPixelSize({ width: 3840, height: 2160 }), { width: 3840, height: 2160 });
  assert.deepEqual(recordingPixelSize({ width: 1001, height: 601 }), { width: 1000, height: 600 });
  const wide = recordingPixelSize({ width: 7680, height: 2160 });
  assert.equal(wide.width, 4096);
  assert.equal(wide.height % 2, 0);
  assert.ok(Math.abs(wide.width / wide.height - 7680 / 2160) < 0.01);
});

test('physical crop scales DIP rects at 150%', () => {
  const crop = physicalCrop({ x: 100, y: 50, width: 200, height: 100 }, { width: 2560, height: 1440 }, { width: 3840, height: 2160 });
  assert.deepEqual(crop, { x: 150, y: 75, width: 300, height: 150 });
});

test('physical crop stays inside the image', () => {
  const crop = physicalCrop({ x: 2500, y: 1400, width: 200, height: 200 }, { width: 2560, height: 1440 }, { width: 3840, height: 2160 });
  assert.equal(crop.x + crop.width, 3840);
  assert.equal(crop.y + crop.height, 2160);
});

test('recording controls sit below the region, or above it near the bottom', () => {
  const size = { width: 440, height: 82 };
  const below = controlPanelFrame({ x: 400, y: 200, width: 600, height: 400 }, workArea, size);
  assert.equal(below.y, 614);
  assert.equal(below.x, Math.round(700 - 220));
  const above = controlPanelFrame({ x: 400, y: 900, width: 600, height: 480 }, workArea, size);
  assert.equal(above.y, 900 - 14 - 82);
});

test('preview window is centered and at least 680 x 500', () => {
  const frame = previewWindowFrame({ width: 3840, height: 2160 }, workArea);
  assert.ok(frame.width >= 680 && frame.height >= 500);
  assert.ok(frame.width <= 1040 && frame.height <= 800);
  assert.equal(frame.x, Math.round((2560 - frame.width) / 2));
});
