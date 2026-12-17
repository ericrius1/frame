'use strict';
// Recording controls: setup bar (Cancel, audio, Record), then timer + Stop.
const AUDIO_ICONS = { none: 'volume-x', microphone: 'mic', system: 'volume-2', both: 'audio-waveform' };
$('#cancel').addEventListener('click', () => command('cancel-recording'));
$('#record').addEventListener('click', () => command('start-recording'));
$('#stop').addEventListener('click', () => command('stop-recording'));
$('#audio').addEventListener('click', (event) => {
  const r = event.currentTarget.getBoundingClientRect();
  command('audio-menu', { x: r.left, y: r.bottom + 4 });
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.preventDefault(); command('cancel-recording'); }
  else if (event.key === 'Enter' && !$('#setup').hidden && !$('#record').disabled) { event.preventDefault(); command('start-recording'); }
});
function render(state) {
  const live = state.isRecording || state.isFinalizing;
  $('#setup').hidden = live;
  $('#live').hidden = !live;
  $('#time').textContent = state.isFinalizing ? 'Finishing…' : state.elapsedText;
  $('#stop').disabled = state.isFinalizing;
  $('#record').disabled = state.isStarting;
  $('#cancel').disabled = state.isStarting;
  $('#audio').disabled = state.isStarting;
  $('#record-label').textContent = state.isStarting ? 'Starting…' : 'Record';
  setIcon($('#audio-icon'), AUDIO_ICONS[state.audioMode] || 'volume-x');
  $('#audio-label').textContent = state.audioTitles[state.audioMode] || 'None';
}
window.frame.on('frame:state', render);
window.frame.invoke('frame:get-state').then(render);
