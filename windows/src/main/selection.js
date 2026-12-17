'use strict';
// Area selection: one transparent overlay window per display. Windows are pooled so
// the overlay appears instantly when a shortcut fires.
const path = require('path');
const { BrowserWindow, screen, ipcMain, globalShortcut } = require('electron');

const UI = path.join(__dirname, '..', 'ui');
const PRELOAD = path.join(__dirname, '..', 'preload.js');

class SelectionController {
  constructor() {
    this.pool = new Map(); // display.id -> { win, display, ready }
    this.pending = null;
    this.kind = 'screenshot';
    this.focusCheck = null;

    ipcMain.on('frame:selection-begin', (event) => {
      if (!this.pending) return;
      for (const { win } of this.pool.values()) {
        if (win.webContents !== event.sender) win.webContents.send('frame:selection-clear');
        else if (!win.isFocused()) win.focus();
      }
    });
    ipcMain.on('frame:selection-complete', (event, rect) => {
      const entry = [...this.pool.values()].find(({ win }) => win.webContents === event.sender);
      if (!entry || !this.pending || !rect) return;
      this.finish({ displayId: entry.display.id, display: entry.display, rect: sanitizeRect(rect, entry.display) });
    });
    ipcMain.on('frame:selection-cancel', () => this.finish(null));
    ipcMain.on('frame:selection-ready', (event) => {
      const entry = [...this.pool.values()].find(({ win }) => win.webContents === event.sender);
      if (entry && entry.onReady) entry.onReady();
    });

    const reset = () => {
      if (this.pending) this.finish(null);
      this.destroyPool();
    };
    screen.on('display-added', reset);
    screen.on('display-removed', reset);
    screen.on('display-metrics-changed', reset);
  }

  get isSelecting() { return Boolean(this.pending); }

  /** Create hidden overlays ahead of time so the first capture is instant. */
  prewarm() {
    for (const display of screen.getAllDisplays()) this.overlayFor(display);
  }

  overlayFor(display) {
    let entry = this.pool.get(display.id);
    if (entry && !entry.win.isDestroyed()) {
      entry.display = display;
      return entry;
    }
    const win = new BrowserWindow({
      ...display.bounds,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      focusable: true,
      thickFrame: false,
      enableLargerThanScreen: true,
      title: 'Frame selection',
      webPreferences: { preload: PRELOAD, backgroundThrottling: false, spellcheck: false }
    });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    win.setContentProtection(true);
    win.setBounds(display.bounds);
    win.setMenu(null);
    entry = { win, display, loaded: null, onReady: null };
    entry.loaded = win.loadFile(path.join(UI, 'selection.html'), {
      query: { displayId: String(display.id), scale: String(display.scaleFactor) }
    }).catch(() => {});
    win.on('blur', () => this.scheduleFocusCheck());
    win.on('closed', () => {
      if (this.pool.get(display.id) === entry) this.pool.delete(display.id);
      if (this.pending) this.finish(null);
    });
    this.pool.set(display.id, entry);
    return entry;
  }

  destroyPool() {
    for (const { win } of this.pool.values()) {
      if (!win.isDestroyed()) win.destroy();
    }
    this.pool.clear();
  }

  select(kind) {
    if (this.pending) this.finish(null);
    this.kind = kind;
    return new Promise((resolve) => {
      this.pending = resolve;
      const displays = screen.getAllDisplays();
      const active = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      // Escape must cancel even if Windows refuses to give the overlay keyboard focus.
      try { globalShortcut.register('Escape', () => this.finish(null)); } catch { /* ignore */ }
      for (const display of displays) {
        const entry = this.overlayFor(display);
        entry.loaded.then(() => {
          if (!this.pending || entry.win.isDestroyed()) return;
          const show = () => {
            entry.onReady = null;
            if (!this.pending || entry.win.isDestroyed()) return;
            entry.win.setBounds(display.bounds);
            entry.win.setAlwaysOnTop(true, 'screen-saver', 1);
            if (display.id === active.id) {
              entry.win.show();
              entry.win.focus();
            } else {
              entry.win.showInactive();
            }
          };
          const fallback = setTimeout(show, 250);
          entry.onReady = () => { clearTimeout(fallback); show(); };
          entry.win.webContents.send('frame:selection-reset', { kind, active: display.id === active.id });
        });
      }
    });
  }

  scheduleFocusCheck() {
    clearTimeout(this.focusCheck);
    this.focusCheck = setTimeout(() => {
      if (!this.pending) return;
      const anyFocused = [...this.pool.values()].some(({ win }) => !win.isDestroyed() && win.isFocused());
      // Switching to another app (Alt+Tab, Win key) cancels, like the Mac overlay.
      if (!anyFocused) this.finish(null);
    }, 180);
  }

  cancel() { this.finish(null); }

  finish(region) {
    const resolve = this.pending;
    if (!resolve) return;
    this.pending = null;
    clearTimeout(this.focusCheck);
    try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
    for (const entry of this.pool.values()) {
      entry.onReady = null;
      if (!entry.win.isDestroyed()) {
        entry.win.webContents.send('frame:selection-clear');
        entry.win.hide();
      }
    }
    resolve(region);
  }
}

function sanitizeRect(rect, display) {
  const width = Math.max(0, Math.min(display.bounds.width, Number(rect.width) || 0));
  const height = Math.max(0, Math.min(display.bounds.height, Number(rect.height) || 0));
  const x = Math.max(0, Math.min(display.bounds.width - width, Number(rect.x) || 0));
  const y = Math.max(0, Math.min(display.bounds.height - height, Number(rect.y) || 0));
  return { x, y, width, height };
}

module.exports = { SelectionController };
