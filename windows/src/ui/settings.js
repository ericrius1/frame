'use strict';

const set = (key, value) => command('set-setting', { key, value });
let presetsFilled = false;

$('#change-folder').addEventListener('click', () => command('choose-save-folder'));
$('#show-folder').addEventListener('click', () => command('open-save-folder'));
for (const button of document.querySelectorAll('[data-side]')) {
  button.addEventListener('click', () => set('previewSide', button.dataset.side));
}
$('#enabled').addEventListener('change', (e) => set('pipelineEnabled', e.target.checked));
$('#auto').addEventListener('change', (e) => set('pipelineAutoSendRecordings', e.target.checked));
$('#reset-endpoint').addEventListener('click', () => command('reset-endpoint'));
$('#test').addEventListener('click', () => command('test-pipeline'));
$('#presets').addEventListener('change', (e) => {
  if (e.target.value) set('pipelineSeries', e.target.value);
  e.target.value = '';
});

// Text fields save as you type, like the Mac app's bound fields.
for (const [id, key] of [['endpoint', 'pipelineEndpointURL'], ['series', 'pipelineSeries'], ['day', 'pipelineCourseDay']]) {
  let timer;
  $(`#${id}`).addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => set(key, e.target.value), 250);
  });
}

function syncField(id, value) {
  const el = $(`#${id}`);
  if (document.activeElement !== el && el.value !== value) el.value = value;
}

function render(state) {
  $('#save-path').textContent = state.saveDirectory;
  $('#show-folder').disabled = false;

  const right = state.previewSide === 'right';
  for (const button of document.querySelectorAll('[data-side]')) {
    button.setAttribute('aria-pressed', String(button.dataset.side === state.previewSide));
  }
  setIcon($('#side-glyph'), right ? 'panel-right' : 'panel-left');
  $('#side-caption').textContent = `New captures stack in the bottom-${right ? 'right' : 'left'} corner of each display.`;

  const p = state.pipeline;
  $('#enabled').checked = p.enabled;
  $('#auto').checked = p.autoSendRecordings;
  $('#auto').disabled = !p.enabled;
  for (const id of ['endpoint', 'series', 'day']) $(`#${id}`).disabled = !p.enabled;
  syncField('endpoint', p.endpointURL);
  syncField('series', p.series);
  syncField('day', p.courseDay);
  $('#reset-endpoint').hidden = !p.defaultEndpointURL || p.endpointURL === p.defaultEndpointURL;
  if (!presetsFilled) {
    for (const preset of p.suggestedSeries) {
      const option = document.createElement('option');
      option.value = preset;
      option.textContent = preset;
      $('#presets').appendChild(option);
    }
    presetsFilled = true;
  }

  const health = p.health || { status: 'idle' };
  const el = $('#health');
  el.className = 'health';
  $('#test').disabled = health.status === 'checking';
  $('#test-label').textContent = health.status === 'checking' ? 'Testing…' : 'Test Pipeline';
  if (health.status === 'reachable') {
    el.classList.add('ok');
    $('#health-text').textContent = `Connected (${health.latencyMs} ms)`;
  } else if (health.status === 'unreachable') {
    el.classList.add('bad');
    $('#health-text').textContent = health.message;
  } else if (health.status === 'checking') {
    $('#health-text').textContent = 'Checking endpoint…';
  } else {
    if (p.enabled) el.classList.add('enabled');
    $('#health-text').textContent = p.summary;
  }
}

window.frame.on('frame:state', render);
window.frame.invoke('frame:get-state').then(render);
