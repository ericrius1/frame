'use strict';
// Shared helpers for Frame windows.
const $ = (selector, root = document) => root.querySelector(selector);

function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    if (el.dataset.iconDone === el.dataset.icon) continue;
    el.innerHTML = window.icon(el.dataset.icon) + el.innerHTML.replace(/^<svg[\s\S]*?<\/svg>/, '');
    el.dataset.iconDone = el.dataset.icon;
  }
}

function setIcon(el, name) {
  if (!el || el.dataset.current === name) return;
  el.innerHTML = window.icon(name);
  el.dataset.current = name;
}

function command(name, arg) {
  window.frame.send('frame:command', name, arg);
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Ctrl+Q quits and Ctrl+, opens Settings from any Frame window, like ⌘Q / ⌘, on the Mac.
window.addEventListener('keydown', (event) => {
  if (!event.ctrlKey || event.altKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  if (key === 'q') { event.preventDefault(); command('quit'); }
  else if (key === ',') { event.preventDefault(); command('settings'); }
});

document.addEventListener('DOMContentLoaded', () => hydrateIcons());
