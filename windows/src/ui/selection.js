'use strict';
// Selection overlay for one display. Coordinates are CSS px (= Electron DIP), top-left origin.

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
const accent = 'rgb(110, 240, 209)';
const scale = Number(window.frame.params.scale) || window.devicePixelRatio || 1;

let drag = null; // { anchor, endpoint, lastPointer, resizeOffset, moving }
let spaceHeld = false;
let pointerId = null;

function bounds() { return { width: window.innerWidth, height: window.innerHeight }; }
function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }
function aligned(p) {
  const dpr = window.devicePixelRatio || scale;
  return { x: Math.round(p.x * dpr) / dpr, y: Math.round(p.y * dpr) / dpr };
}

function rectOf(d) {
  if (!d) return null;
  return {
    x: Math.min(d.anchor.x, d.endpoint.x), y: Math.min(d.anchor.y, d.endpoint.y),
    width: Math.abs(d.endpoint.x - d.anchor.x), height: Math.abs(d.endpoint.y - d.anchor.y)
  };
}

// Same rules as the Mac SelectionDrag: moving clamps the whole rect to the display;
// resizing continues from where the move left the endpoint.
function update(pointer) {
  if (!drag) return;
  const b = bounds();
  if (drag.moving) {
    const r = rectOf(drag);
    const dx = clamp(pointer.x - drag.lastPointer.x, -r.x, b.width - (r.x + r.width));
    const dy = clamp(pointer.y - drag.lastPointer.y, -r.y, b.height - (r.y + r.height));
    drag.anchor = { x: drag.anchor.x + dx, y: drag.anchor.y + dy };
    drag.endpoint = { x: drag.endpoint.x + dx, y: drag.endpoint.y + dy };
  } else {
    drag.endpoint = {
      x: clamp(pointer.x + drag.resizeOffset.x, 0, b.width),
      y: clamp(pointer.y + drag.resizeOffset.y, 0, b.height)
    };
  }
  drag.lastPointer = pointer;
}

function setMoving(moving, pointer) {
  if (!drag || drag.moving === moving) return;
  update(pointer);
  drag.moving = moving;
  if (!moving) drag.resizeOffset = { x: drag.endpoint.x - pointer.x, y: drag.endpoint.y - pointer.y };
}

let lastPointer = { x: 0, y: 0 };

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
  draw();
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  const r = rectOf(drag);
  const hasRect = r && r.width > 0 && r.height > 0;
  ctx.beginPath();
  ctx.rect(0, 0, window.innerWidth, window.innerHeight);
  if (hasRect) ctx.rect(r.x, r.y, r.width, r.height);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.38)';
  ctx.fill('evenodd');
  document.body.classList.toggle('moving', Boolean(drag && drag.moving));
  if (!hasRect) return;

  // Outline on device-pixel centers so it stays a crisp single line.
  const half = 0.5 / dpr;
  ctx.lineWidth = 1 / dpr;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.strokeRect(r.x + half, r.y + half, r.width - 2 * half, r.height - 2 * half);

  const length = Math.min(13, Math.min(r.width, r.height) / 3);
  ctx.lineWidth = 3;
  ctx.lineCap = 'square';
  ctx.strokeStyle = accent;
  for (const [x, y, dx, dy] of [[r.x, r.y, 1, 1], [r.x + r.width, r.y, -1, 1], [r.x, r.y + r.height, 1, -1], [r.x + r.width, r.y + r.height, -1, -1]]) {
    ctx.beginPath();
    ctx.moveTo(x, y + length * dy);
    ctx.lineTo(x, y);
    ctx.lineTo(x + length * dx, y);
    ctx.stroke();
  }

  const label = `${Math.round(r.width * scale)} × ${Math.round(r.height * scale)} px`;
  ctx.font = '500 12px "Cascadia Mono", Consolas, monospace';
  const textWidth = ctx.measureText(label).width;
  const pill = { width: textWidth + 24, height: 30 };
  const px = clamp(r.x + r.width / 2 - pill.width / 2, 10, window.innerWidth - pill.width - 10);
  const below = r.y + r.height + 12;
  const py = below + pill.height <= window.innerHeight - 10 ? below : Math.max(10, r.y - pill.height - 12);
  ctx.fillStyle = 'rgba(18, 18, 18, 0.94)';
  ctx.beginPath();
  ctx.roundRect(px, py, pill.width, pill.height, 9);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, px + 12, py + pill.height / 2 + 0.5);
}

function point(event) { return aligned({ x: event.clientX, y: event.clientY }); }

window.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.target.closest('#instructions')) return;
  window.frame.send('frame:selection-begin');
  const start = point(event);
  const b = bounds();
  const anchor = { x: clamp(start.x, 0, b.width), y: clamp(start.y, 0, b.height) };
  drag = { anchor, endpoint: { ...anchor }, lastPointer: start, resizeOffset: { x: 0, y: 0 }, moving: false };
  if (spaceHeld) setMoving(true, start);
  pointerId = event.pointerId;
  canvas.setPointerCapture(pointerId);
  lastPointer = start;
  draw();
});

window.addEventListener('pointermove', (event) => {
  lastPointer = point(event);
  if (!drag || event.pointerId !== pointerId) return;
  update(lastPointer);
  draw();
});

window.addEventListener('pointerup', (event) => {
  if (!drag || event.pointerId !== pointerId) return;
  update(point(event));
  const r = rectOf(drag);
  drag = null;
  pointerId = null;
  if (r.width < 8 || r.height < 8) { draw(); return; }
  draw();
  window.frame.send('frame:selection-complete', r);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.preventDefault(); window.frame.send('frame:selection-cancel'); return; }
  if (event.code === 'Space') {
    event.preventDefault();
    if (!spaceHeld) { spaceHeld = true; setMoving(true, lastPointer); draw(); }
  }
});
window.addEventListener('keyup', (event) => {
  if (event.code === 'Space') {
    event.preventDefault();
    spaceHeld = false;
    setMoving(false, lastPointer);
    draw();
  }
});
window.addEventListener('blur', () => { spaceHeld = false; });
window.addEventListener('contextmenu', (event) => event.preventDefault());

document.getElementById('cancel').addEventListener('click', () => window.frame.send('frame:selection-cancel'));

window.frame.on('frame:selection-reset', ({ kind }) => {
  drag = null;
  spaceHeld = false;
  document.getElementById('title').textContent = kind === 'recording' ? 'Drag to select recording area' : 'Drag to capture';
  resize();
  // The window is still hidden here, so no animation frame would fire.
  setTimeout(() => window.frame.send('frame:selection-ready'), 0);
});
window.frame.on('frame:selection-clear', () => { drag = null; draw(); });
window.addEventListener('resize', resize);
resize();
