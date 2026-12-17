'use strict';

const MODES = [
  { id: 'none', label: 'None', icon: 'volume-x', detail: 'A silent screen recording.' },
  { id: 'microphone', label: 'Microphone', icon: 'mic', detail: 'Your voice from the default microphone.' },
  { id: 'system', label: 'System audio', icon: 'volume-2', detail: 'The sound playing on your PC.' },
  { id: 'both', label: 'Both', icon: 'audio-waveform', detail: 'Your voice and PC audio, together.' }
];

const modesEl = $('#modes');
for (const mode of MODES) {
  const button = document.createElement('button');
  button.className = 'mode';
  button.dataset.mode = mode.id;
  button.innerHTML = `<span class="glyph">${window.icon(mode.icon)}</span><span>${mode.label}</span>`;
  button.setAttribute('aria-label', mode.label);
  button.addEventListener('click', () => command('set-audio', mode.id));
  modesEl.appendChild(button);
}

$('#shot').addEventListener('click', () => command('screenshot'));
$('#rec').addEventListener('click', () => command('toggle-recording'));
$('#settings').addEventListener('click', () => command('settings'));
$('#quit').addEventListener('click', () => command('quit'));

function statusRow({ icon, title, detail, ready, action, actionLabel, extra = '' }) {
  return `<div class="row ${ready ? 'ready' : ''}">
    <span class="glyph">${window.icon(icon)}</span>
    <div class="text"><div class="title">${escapeHTML(title)}</div><div class="detail">${escapeHTML(detail)}</div>${extra}</div>
    ${action ? `<button class="btn small" data-action="${action}">${escapeHTML(actionLabel)}</button>` : ''}
  </div>`;
}

function render(state) {
  const recording = state.isRecording;
  const pill = $('#pill');
  pill.classList.toggle('recording', recording);
  $('#pill-text').textContent = recording ? state.elapsedText : 'IN YOUR TRAY';

  $('#shot').disabled = state.busy;
  $('#rec').disabled = state.busy && !recording;
  setIcon($('#rec-icon'), recording ? 'circle-stop' : 'circle-dot');
  $('#rec-title').textContent = recording ? 'Stop recording' : 'Record your screen';
  $('#rec-detail').textContent = recording ? 'Finish and open your preview.' : 'A moment, in motion.';
  $('#shot-key').textContent = state.shortcutLabels.screenshot;
  $('#rec-key').textContent = state.shortcutLabels.recording;

  const locked = state.isRecording || state.isStarting || state.isFinalizing;
  for (const button of modesEl.children) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === state.audioMode));
    button.disabled = locked;
  }
  $('#audio-detail').textContent = (MODES.find((m) => m.id === state.audioMode) || MODES[0]).detail;

  const p = state.pipeline;
  let html = statusRow({
    icon: 'shield-check', ready: true, title: 'Screen capture is ready',
    detail: 'Screenshots and recordings stay on your PC unless you pipe them.'
  });
  html += '<div class="divider"></div>';
  html += statusRow({
    icon: 'send', ready: p.enabled,
    title: p.enabled ? (p.autoSendRecordings ? 'Auto-piping finished recordings' : 'Media pipeline ready') : 'Media pipeline paused',
    detail: p.enabled ? `${p.summary} · ${p.endpointURL || 'No endpoint set'}` : 'Enable in Settings to pipe recordings or captures to an HTTP endpoint.',
    action: 'settings', actionLabel: 'Configure'
  });
  if (!state.shortcuts.screenshot || !state.shortcuts.recording) {
    html += '<div class="divider"></div>';
    html += statusRow({
      icon: 'keyboard', ready: false, title: 'Make room for your shortcuts',
      detail: `Another app is using ${[!state.shortcuts.screenshot && 'Ctrl+Shift+4', !state.shortcuts.recording && 'Ctrl+Shift+R'].filter(Boolean).join(' and ')}. Quit it, then retry.`,
      action: 'refresh-shortcuts', actionLabel: 'Recheck'
    });
  }
  if (!state.ffmpeg) {
    html += '<div class="divider"></div>';
    html += statusRow({
      icon: 'triangle-alert', ready: false, title: 'Trimming needs ffmpeg',
      detail: 'Recordings still save. Install ffmpeg (winget install ffmpeg) for trimming and fast-start MP4s.'
    });
  }
  if (state.notice) html += `<div id="notice">${escapeHTML(state.notice)}</div>`;
  $('#status').innerHTML = html;

  const right = state.previewSide === 'right';
  setIcon($('#side-icon'), right ? 'panel-right' : 'panel-left');
  $('#side-text').textContent = `Captures appear in the bottom-${right ? 'right' : 'left'} corner.`;
}

$('#status').addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (button) command(button.dataset.action);
});

window.frame.on('frame:state', render);
window.frame.invoke('frame:get-state').then(render);
