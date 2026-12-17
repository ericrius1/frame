'use strict';
// Recording preview & trim window: a port of the Mac VideoPreviewView.

const MIN_SPAN = 0.1;
const video = $('#video');
const film = $('#film');

let item = null;
let duration = 0;
let currentTime = 0;
let trimMode = false;
let range = { start: 0, end: 0 };
let trimming = false;
let copiedUntil = 0;
let dragEdge = null;
let filmstripFor = null;

function formatTime(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const tenthsTotal = Math.round(safe * 10);
  const tenths = tenthsTotal % 10;
  const total = Math.floor(tenthsTotal / 10);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}.${tenths}`;
}

const hasTrimChanges = () => duration > 0 && (range.start > 0.02 || range.end < duration - 0.02);
const pipelineStatus = () => (item && item.pipeline && item.pipeline.status) || 'idle';
const send = (action, extra = {}) => item && window.frame.send('frame:preview-action', { id: item.id, action, ...extra });
const noteText = () => $('#note').value.trim() || null;

function clampRange(start, end) {
  const total = Math.max(0, duration);
  const minSpan = Math.min(MIN_SPAN, total);
  let s = Math.min(Math.max(0, start), Math.max(0, total - minSpan));
  let e = Math.min(Math.max(s + minSpan, end), total);
  return { start: s, end: e };
}

// ------------------------------------------------------------------ actions

function togglePlayback() {
  if (trimming) return;
  if (!video.paused) { video.pause(); return; }
  if (trimMode && (video.currentTime < range.start || video.currentTime >= range.end - 0.05)) {
    video.currentTime = range.start;
  } else if (!trimMode && video.currentTime >= duration - 0.05) {
    video.currentTime = 0;
  }
  video.play().catch(() => {});
}

function scrub(seconds) {
  const t = Math.min(Math.max(0, seconds), duration || 0);
  video.currentTime = t;
  currentTime = t;
  render();
}

function step(delta) {
  video.pause();
  scrub(video.currentTime + delta);
}

function enterTrim() {
  if (!item || trimMode || trimming) return;
  if (!item.hasFFmpeg) {
    showTrimError('Trimming needs ffmpeg. Install it with: winget install Gyan.FFmpeg');
    return;
  }
  trimMode = true;
  range = { start: 0, end: duration };
  render();
  // Measure the strip after the trim bar is laid out.
  requestAnimationFrame(() => buildFilmstrip());
}

function exitTrim() {
  if (trimming) return;
  trimMode = false;
  dragEdge = null;
  render();
}

function toggleTrim() { trimMode ? exitTrim() : enterTrim(); }

function setIn() {
  if (!trimMode) enterTrim();
  if (!trimMode) return;
  range = clampRange(Math.min(video.currentTime, range.end - MIN_SPAN), range.end);
  render();
}

function setOut() {
  if (!trimMode) enterTrim();
  if (!trimMode) return;
  range = clampRange(range.start, Math.max(video.currentTime, range.start + MIN_SPAN));
  render();
}

function performTrim({ andSave = false, andPipe = false } = {}) {
  if (trimming) return;
  if (!hasTrimChanges()) {
    if (andSave) send('save');
    if (andPipe) send('pipe', { note: noteText() });
    return;
  }
  video.pause();
  hideTrimError();
  trimming = true;
  setProgress(0);
  render();
  send('trim', { start: range.start, end: range.end, andSave, andPipe, note: noteText() });
}

function saveOrTrimAndSave() {
  if (trimMode && hasTrimChanges()) performTrim({ andSave: true });
  else send('save');
}

function pipeOrTrimAndPipe() {
  if (pipelineStatus() === 'uploading' || trimming) return;
  if (trimMode && hasTrimChanges()) performTrim({ andPipe: true });
  else send('pipe', { note: noteText() });
}

function copy() {
  send('copy');
  copiedUntil = Date.now() + 1600;
  render();
  setTimeout(render, 1650);
}

// ------------------------------------------------------------------ filmstrip

async function buildFilmstrip() {
  if (!item || filmstripFor === item.src) { drawFilmstrip(); return; }
  filmstripFor = item.src;
  const forSrc = item.src;
  const source = $('#film-source');
  const canvas = $('#film-canvas');
  const rect = film.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#05070a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const aspect = item.pixelSize.width / Math.max(1, item.pixelSize.height);
  const tileW = Math.max(24, canvas.height * aspect);
  const count = Math.max(4, Math.min(24, Math.ceil(canvas.width / tileW)));
  const w = canvas.width / count;

  source.src = item.src;
  try {
    await new Promise((resolve, reject) => {
      source.onloadeddata = resolve;
      source.onerror = () => reject(new Error('filmstrip'));
    });
    const total = Number.isFinite(source.duration) ? source.duration : duration;
    for (let i = 0; i < count; i += 1) {
      if (filmstripFor !== forSrc) return;
      const t = Math.min(total - 0.05, ((i + 0.5) / count) * total);
      await new Promise((resolve) => {
        source.onseeked = resolve;
        source.currentTime = Math.max(0, t);
      });
      // Cover-fit each tile.
      const vw = source.videoWidth;
      const vh = source.videoHeight;
      const scale = Math.max(w / vw, canvas.height / vh);
      const sw = w / scale;
      const sh = canvas.height / scale;
      ctx.drawImage(source, (vw - sw) / 2, (vh - sh) / 2, sw, sh, i * w, 0, Math.ceil(w), canvas.height);
    }
  } catch {
    // Leave the dark strip; trimming still works.
  } finally {
    source.removeAttribute('src');
    source.load();
  }
  drawFilmstrip();
}

function drawFilmstrip() {
  const width = film.clientWidth;
  if (!duration || !width) return;
  const x = (t) => (t / duration) * width;
  const sx = x(range.start);
  const ex = x(range.end);
  $('#shade-left').style.cssText = `left:0;width:${sx}px`;
  $('#shade-right').style.cssText = `left:${ex}px;right:0`;
  $('#film-window').style.cssText = `left:${sx}px;width:${Math.max(0, ex - sx)}px`;
  $('#handle-start').style.left = `${sx}px`;
  $('#handle-end').style.left = `${Math.max(sx + 14, ex - 14)}px`;
  $('#film-head').style.left = `${x(currentTime)}px`;
}

function timeAtClientX(clientX) {
  const rect = film.getBoundingClientRect();
  return Math.min(Math.max(0, (clientX - rect.left) / rect.width), 1) * duration;
}

film.addEventListener('pointerdown', (event) => {
  if (!trimMode || trimming) return;
  film.setPointerCapture(event.pointerId);
  if (event.target.id === 'handle-start') dragEdge = 'start';
  else if (event.target.id === 'handle-end') dragEdge = 'end';
  else dragEdge = 'scrub';
  video.pause();
  onFilmDrag(event);
});
film.addEventListener('pointermove', (event) => { if (dragEdge) onFilmDrag(event); });
film.addEventListener('pointerup', () => { dragEdge = null; render(); });
film.addEventListener('pointercancel', () => { dragEdge = null; render(); });

function onFilmDrag(event) {
  const t = timeAtClientX(event.clientX);
  if (dragEdge === 'start') {
    range = clampRange(Math.min(t, range.end - MIN_SPAN), range.end);
    scrub(range.start);
  } else if (dragEdge === 'end') {
    range = clampRange(range.start, Math.max(t, range.start + MIN_SPAN));
    scrub(range.end);
  } else {
    scrub(t);
  }
}

// ------------------------------------------------------------------ scrubber

const scrubber = $('#scrub');
let scrubbing = false;
scrubber.addEventListener('pointerdown', (event) => {
  scrubbing = true;
  scrubber.setPointerCapture(event.pointerId);
  onScrub(event);
});
scrubber.addEventListener('pointermove', (event) => { if (scrubbing) onScrub(event); });
scrubber.addEventListener('pointerup', () => { scrubbing = false; });
function onScrub(event) {
  const rect = scrubber.getBoundingClientRect();
  scrub(Math.min(Math.max(0, (event.clientX - rect.left) / rect.width), 1) * duration);
}

// ------------------------------------------------------------------ render

function setTool(button, iconName, label, tone, title, disabled = false) {
  const html = `<span class="glyph">${window.icon(iconName)}</span>${escapeHTML(label)}`;
  if (button.dataset.html !== html) { button.innerHTML = html; button.dataset.html = html; }
  button.classList.toggle('mint', tone === 'mint');
  button.classList.toggle('warn', tone === 'warn');
  button.title = title;
  button.disabled = disabled;
}

function setInner(el, html) {
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
}

function render() {
  if (!item) return;
  const playing = !video.paused;
  $('#kind-label').textContent = item.isTrimmed ? 'TRIMMED' : 'RECORDING';
  setIcon($('#kind-icon'), item.isTrimmed ? 'scissors' : 'circle-dot');
  $('#dims').textContent = `${item.pixelSize.width} × ${item.pixelSize.height}  ·  ${formatTime(duration)}`;
  $('#revert').hidden = !item.canRevert;
  $('#revert').disabled = trimming;
  document.title = item.path.split(/[\\/]/).pop();

  const copied = Date.now() < copiedUntil;
  setTool($('#copy'), copied ? 'check' : 'copy', copied ? 'Copied' : 'Copy', copied ? 'mint' : '', 'Copy video (Ctrl+C)');
  const save = item.save;
  setTool($('#save'), save.saved ? 'circle-check' : 'download', save.label, save.saved ? 'mint' : '',
    save.saved ? `Saved to ${save.savedPath} — click to show in File Explorer` : 'Save to your default folder (Ctrl+S)',
    save.saving || trimming);

  const status = pipelineStatus();
  const p = item.pipeline || {};
  const trimAndPipe = trimMode && hasTrimChanges();
  const pipeIcon = { idle: 'send', uploading: 'circle-arrow-up', sent: 'circle-check', failed: 'refresh-cw' }[status];
  const pipeTitle = { idle: trimAndPipe ? 'Trim & Pipe' : 'Pipe', uploading: 'Piping…', sent: p.summary || 'Sent', failed: 'Retry' }[status];
  const pipeHelp = {
    idle: trimAndPipe ? 'Trim clip and send to media pipeline (Ctrl+P)' : 'Send clip to media pipeline (Ctrl+P)',
    uploading: 'Uploading clip to media pipeline…',
    sent: `${p.summary} — click to send again (Ctrl+P)`,
    failed: `Pipeline upload failed: ${p.message} — click to retry (Ctrl+P)`
  }[status];
  const pipeTone = status === 'failed' ? 'warn' : (status === 'idle' ? '' : 'mint');
  setTool($('#pipe'), pipeIcon, pipeTitle, pipeTone, pipeHelp, status === 'uploading' || trimming);

  $('#big-play').classList.toggle('hide', playing || Boolean(dragEdge) || trimming);
  $('#progress').hidden = !trimming;

  // Playback row.
  $('#playback').hidden = trimMode;
  setInner($('#play'), window.icon(playing ? 'pause' : 'play'));
  $('#play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('#current').textContent = formatTime(currentTime);
  $('#total').textContent = formatTime(duration);
  const fraction = duration ? Math.min(1, currentTime / duration) : 0;
  $('#scrub-fill').style.width = `${fraction * 100}%`;
  $('#scrub-knob').style.left = `${fraction * 100}%`;
  const hasAudio = video.mozHasAudio || (video.webkitAudioDecodedByteCount > 0) || (video.audioTracks && video.audioTracks.length > 0);
  $('#mute').hidden = !hasAudio;
  setInner($('#mute'), window.icon(video.muted ? 'volume-x' : 'volume-2'));
  $('#mute').classList.toggle('muted', video.muted);
  $('#mute').title = video.muted ? 'Unmute' : 'Mute';

  // Trim row.
  $('#trimmer').hidden = !trimMode;
  const changed = hasTrimChanges();
  $('#in-time').textContent = formatTime(range.start);
  $('#out-time').textContent = formatTime(range.end);
  $('#span').textContent = formatTime(range.end - range.start);
  $('#reset').hidden = !changed;
  for (const id of ['#set-in', '#set-out', '#reset', '#cancel-trim', '#preview-play']) $(id).disabled = trimming;
  film.classList.toggle('disabled', trimming);
  setInner($('#preview-play'), `${window.icon(playing ? 'pause' : 'play')}${playing ? 'Pause' : 'Preview'}`);
  $('#apply').classList.toggle('ready', changed);
  $('#apply').disabled = !changed || trimming;
  setInner($('#trim-save'), `${window.icon(changed ? 'scissors' : 'download')}${changed ? 'Trim &amp; Save' : (save.saved ? 'Saved' : 'Save')}`);
  $('#trim-save').disabled = trimming || save.saving;
  $('#trim-save').title = changed ? 'Trim video and save to your default folder (Ctrl+S)' : 'Save video to your default folder (Ctrl+S)';
  if (trimMode) drawFilmstrip();

  // Pipeline note bar.
  const chip = $('#chip');
  if (status === 'uploading') {
    chip.hidden = false;
    setInner(chip, 'Piping…');
  } else if (status === 'sent') {
    chip.hidden = false;
    setInner(chip, `${window.icon('circle-check')}${escapeHTML(p.summary)}`);
  } else {
    chip.hidden = true;
  }
  const failed = status === 'failed';
  setInner($('#send'), `${window.icon(pipeIcon)}${trimAndPipe ? 'Trim &amp; Pipe' : (failed ? 'Retry Pipeline' : 'Send to Pipeline')}`);
  $('#send').classList.toggle('warn', failed);
  $('#send').disabled = status === 'uploading' || trimming;
  $('#send').title = pipeHelp;
  $('#pipe-error').hidden = !failed;
  $('#pipe-error-text').textContent = failed ? p.message : '';
}

function setProgress(fraction) {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  $('#progress-fill').style.width = `${pct}%`;
  $('#progress-text').textContent = `Trimming video… ${pct}%`;
}

function showTrimError(message) {
  $('#trim-error-text').textContent = message;
  $('#trim-error').hidden = false;
}
function hideTrimError() { $('#trim-error').hidden = true; }

// ------------------------------------------------------------------ video events

function readDuration() {
  const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (item && item.duration) || 0;
  if (Math.abs(d - duration) > 0.001) {
    const wasFull = !trimMode || !hasTrimChanges();
    duration = d;
    range = wasFull ? { start: 0, end: d } : clampRange(range.start, range.end);
  }
}

video.addEventListener('loadedmetadata', () => { readDuration(); render(); });
video.addEventListener('durationchange', () => { readDuration(); render(); });
video.addEventListener('play', render);
video.addEventListener('pause', render);
video.addEventListener('ended', render);
video.addEventListener('volumechange', render);
video.addEventListener('loadeddata', render);
video.addEventListener('click', togglePlayback);
video.addEventListener('error', () => showTrimError('This recording could not be played here. Use Open in default player.'));

function tick() {
  if (!video.paused) {
    currentTime = video.currentTime;
    if (trimMode && currentTime >= range.end) {
      video.pause();
      video.currentTime = range.end;
      currentTime = range.end;
    }
    render();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
video.addEventListener('seeked', () => { currentTime = video.currentTime; render(); });

// ------------------------------------------------------------------ wiring

$('#big-play').addEventListener('click', togglePlayback);
$('#play').addEventListener('click', togglePlayback);
$('#preview-play').addEventListener('click', togglePlayback);
$('#mute').addEventListener('click', () => { video.muted = !video.muted; });
$('#trim').addEventListener('click', enterTrim);
$('#cancel-trim').addEventListener('click', exitTrim);
$('#set-in').addEventListener('click', setIn);
$('#set-out').addEventListener('click', setOut);
$('#reset').addEventListener('click', () => { range = { start: 0, end: duration }; render(); });
$('#apply').addEventListener('click', () => performTrim());
$('#trim-save').addEventListener('click', saveOrTrimAndSave);
$('#copy').addEventListener('click', copy);
$('#save').addEventListener('click', () => send('save'));
$('#pipe').addEventListener('click', pipeOrTrimAndPipe);
$('#send').addEventListener('click', pipeOrTrimAndPipe);
$('#pipe-retry').addEventListener('click', pipeOrTrimAndPipe);
$('#external').addEventListener('click', () => send('external'));
$('#revert').addEventListener('click', () => send('revert'));
$('#trim-error-close').addEventListener('click', hideTrimError);
$('#share').addEventListener('click', (event) => {
  const r = event.currentTarget.getBoundingClientRect();
  send('share', { point: { x: r.left, y: r.bottom } });
});
$('#note').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); pipeOrTrimAndPipe(); }
  else if (event.key === 'Escape') { event.preventDefault(); event.target.blur(); }
  event.stopPropagation();
});
window.addEventListener('resize', () => { if (trimMode) { filmstripFor = null; buildFilmstrip(); } });

window.addEventListener('keydown', (event) => {
  if (event.target && event.target.tagName === 'INPUT') return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey && !event.altKey) {
    const map = { c: copy, s: saveOrTrimAndSave, p: pipeOrTrimAndPipe, t: toggleTrim, w: () => send('close') };
    if (map[key] && !event.shiftKey) { event.preventDefault(); map[key](); }
    return;
  }
  if (event.altKey) return;
  switch (event.key) {
    case ' ': event.preventDefault(); togglePlayback(); break;
    case 'ArrowLeft': event.preventDefault(); step(event.shiftKey ? -1 : -0.1); break;
    case 'ArrowRight': event.preventDefault(); step(event.shiftKey ? 1 : 0.1); break;
    case 'Enter': if (trimMode && hasTrimChanges()) { event.preventDefault(); performTrim(); } break;
    case 'Escape': event.preventDefault(); if (trimMode) exitTrim(); else send('close'); break;
    default:
      if (key === 't') toggleTrim();
      else if (key === 'i') setIn();
      else if (key === 'o') setOut();
  }
});

// ------------------------------------------------------------------ IPC

window.frame.on('frame:preview-item', (next) => {
  const firstLoad = !item;
  const srcChanged = firstLoad || item.src !== next.src;
  item = next;
  if (srcChanged) {
    video.pause();
    duration = next.duration || 0;
    currentTime = 0;
    range = { start: 0, end: duration };
    video.src = next.src;
    filmstripFor = null;
    trimMode = false;
  }
  render();
  if (next.startTrimming) {
    if (Number.isFinite(video.duration) && video.duration > 0) enterTrim();
    else video.addEventListener('loadedmetadata', () => enterTrim(), { once: true });
  } else if (firstLoad) {
    video.play().catch(() => {});
  }
});
window.frame.on('frame:preview-enter-trim', enterTrim);
window.frame.on('frame:preview-pause', () => video.pause());
window.frame.on('frame:preview-trim-progress', setProgress);
window.frame.on('frame:preview-trim-done', () => {
  trimming = false;
  trimMode = false;
  dragEdge = null;
  setProgress(1);
  render();
});
window.frame.on('frame:preview-trim-error', (message) => {
  trimming = false;
  showTrimError(`Trim failed: ${message}`);
  render();
});
