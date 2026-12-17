'use strict';
// Capture cards for one display. Column-reverse keeps the newest card at the bottom.

const scroller = $('#scroller');
const cards = new Map();
let activeId = null;

function action(name, id, extra = {}) {
  window.frame.send('frame:shelf-action', { action: name, id, ...extra });
}

function makeCard(id) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = id;
  el.innerHTML = `
    <header>
      <span class="check glyph">${window.icon('circle-check')}</span>
      <span class="title"></span>
      <button class="close" title="Dismiss preview (Ctrl+W)" aria-label="Dismiss preview">${window.icon('x')}</button>
    </header>
    <div class="thumb" draggable="true">
      <img alt="">
      <span class="play" hidden>${window.icon('play')}</span>
      <button class="badge"></button>
      <button class="trim" hidden title="Quick trim video (Ctrl+T)"><span class="glyph">${window.icon('scissors')}</span>Trim</button>
    </div>
    <div class="meta"><span class="detail"></span><span class="drag">Drag to share ↗</span></div>
    <div class="actions">
      <button class="action copy" style="width:67px"></button>
      <button class="action save" style="width:67px"></button>
      <button class="action pipe" style="width:75px"></button>
      <button class="action share" style="width:67px" title="Open the Windows share sheet"><span class="glyph">${window.icon('share-2')}</span>Share</button>
    </div>`;
  el.addEventListener('pointerdown', () => {
    if (activeId !== id) action('activate', id);
  });
  el.querySelector('.close').addEventListener('click', () => action('dismiss', id));
  el.querySelector('.copy').addEventListener('click', () => action('copy', id));
  el.querySelector('.save').addEventListener('click', () => action('save', id));
  el.querySelector('.pipe').addEventListener('click', () => action('pipe', id));
  el.querySelector('.badge').addEventListener('click', (event) => {
    event.stopPropagation();
    if (event.currentTarget.classList.contains('failed')) action('pipe', id);
  });
  el.querySelector('.share').addEventListener('click', (event) => {
    const r = event.currentTarget.getBoundingClientRect();
    action('share', id, { point: { x: r.left, y: r.top } });
  });
  el.querySelector('.trim').addEventListener('click', (event) => { event.stopPropagation(); action('trim', id); });
  const thumb = el.querySelector('.thumb');
  thumb.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    action('open', id);
  });
  thumb.addEventListener('dragstart', (event) => {
    event.preventDefault();
    window.frame.send('frame:shelf-drag', id);
  });
  return el;
}

function setButton(button, iconName, label, { tone = '', title, disabled = false } = {}) {
  const html = `<span class="glyph">${window.icon(iconName)}</span>${escapeHTML(label)}`;
  if (button.dataset.html !== html) { button.innerHTML = html; button.dataset.html = html; }
  button.classList.toggle('mint', tone === 'mint');
  button.classList.toggle('warn', tone === 'warn');
  button.disabled = disabled;
  if (title) button.title = title;
  button.setAttribute('aria-label', label);
}

function updateCard(el, card) {
  el.classList.toggle('active', card.id === activeId);
  el.querySelector('.title').textContent = card.title;
  el.querySelector('.detail').textContent = card.detail;
  const img = el.querySelector('img');
  if (card.thumbnail && img.dataset.src !== card.thumbnail) { img.src = card.thumbnail; img.dataset.src = card.thumbnail; }
  const recording = card.kind === 'recording';
  el.querySelector('.play').hidden = !recording;
  el.querySelector('.trim').hidden = !recording;
  el.querySelector('.thumb').title = recording ? 'Click to play & trim. Drag to any app.' : 'Click to open. Drag to any app.';

  setButton(el.querySelector('.copy'), card.copied ? 'check' : 'copy', card.copied ? 'Copied' : 'Copy',
    { tone: card.copied ? 'mint' : '', title: 'Copy capture (Ctrl+C)' });
  setButton(el.querySelector('.save'), card.save.saved ? 'circle-check' : 'download', card.save.label,
    { tone: card.save.saved ? 'mint' : '', title: card.save.tooltip, disabled: card.save.saving });

  const p = card.pipeline;
  const pipe = el.querySelector('.pipe');
  const badge = el.querySelector('.badge');
  badge.className = 'badge';
  if (p.status === 'uploading') {
    setButton(pipe, 'circle-arrow-up', 'Piping…', { tone: 'mint', title: 'Uploading capture to media pipeline…', disabled: true });
    badge.classList.add('show');
    badge.innerHTML = `<span class="glyph">${window.icon('circle-arrow-up')}</span>Piping…`;
  } else if (p.status === 'sent') {
    setButton(pipe, 'circle-check', 'Sent', { tone: 'mint', title: `${p.summary} — click to send again (Ctrl+P)` });
    badge.classList.add('show', 'sent');
    badge.innerHTML = `<span class="glyph">${window.icon('circle-check')}</span>${escapeHTML(p.summary)}`;
    badge.title = p.summary;
  } else if (p.status === 'failed') {
    setButton(pipe, 'refresh-cw', 'Retry', { tone: 'warn', title: `Pipeline upload failed: ${p.message} — click to retry (Ctrl+P)` });
    badge.classList.add('show', 'failed');
    badge.innerHTML = `<span class="glyph">${window.icon('triangle-alert')}</span>Retry`;
    badge.title = `Pipeline upload failed: ${p.message} — click to retry`;
  } else {
    setButton(pipe, 'send', 'Pipe', { title: 'Send capture to media pipeline (Ctrl+P)' });
  }
}

window.frame.on('frame:shelf-update', (update) => {
  activeId = update.activeId;
  const keep = new Set(update.cards.map((c) => c.id));
  for (const [id, el] of cards) {
    if (!keep.has(id)) { el.remove(); cards.delete(id); }
  }
  update.cards.forEach((card, index) => {
    let el = cards.get(card.id);
    if (!el) { el = makeCard(card.id); cards.set(card.id, el); }
    updateCard(el, card);
    if (scroller.children[index] !== el) scroller.insertBefore(el, scroller.children[index] || null);
  });
  if (update.resetScroll) scroller.scrollTop = 0;
});

// Keyboard shortcuts act on the selected card, like ⌘C / ⌘S / ⌘W on the Mac.
window.addEventListener('keydown', (event) => {
  const key = event.key.toLowerCase();
  if (event.key === 'Escape') { action('dismiss'); return; }
  if (!event.ctrlKey || event.altKey || event.shiftKey) return;
  const map = { c: 'copy', s: 'save', p: 'pipe', t: 'trim', w: 'dismiss' };
  if (map[key]) { event.preventDefault(); action(map[key]); }
});

// Let clicks through the transparent margins around the cards.
let ignoring = true;
function setIgnore(value) {
  if (value === ignoring) return;
  ignoring = value;
  window.frame.send('frame:shelf-ignore-mouse', value);
}
window.addEventListener('mousemove', (event) => {
  const overCard = Boolean(event.target.closest && event.target.closest('.card'));
  const overScrollbar = event.target === scroller && event.offsetX > scroller.clientWidth;
  setIgnore(!(overCard || overScrollbar));
});
document.addEventListener('mouseleave', () => setIgnore(true));
