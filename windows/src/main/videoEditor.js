'use strict';
// Recording preview & trim windows (one per capture card), like the Mac VideoPreviewWindow.
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { BrowserWindow, screen, ipcMain, shell } = require('electron');
const { previewWindowFrame } = require('./geometry');
const { trimmedPath } = require('./captureFiles');
const ffmpeg = require('./ffmpeg');

const UI = path.join(__dirname, '..', 'ui');
const PRELOAD = path.join(__dirname, '..', 'preload.js');
const ICON = path.join(__dirname, '..', '..', 'assets', 'frame.ico');

class VideoEditors {
  constructor({ capturesDir, thumbsDir, onBusyChanged, onQuit }) {
    this.capturesDir = capturesDir;
    this.thumbsDir = thumbsDir;
    this.onBusyChanged = onBusyChanged || (() => {});
    this.onQuit = onQuit || (() => {});
    this.shelf = null; // set by the app after both exist
    this.editors = new Map(); // capture id -> { win, ready, trimming, hiddenForCapture }

    ipcMain.on('frame:preview-action', (event, message = {}) => {
      const id = message.id;
      const editor = this.editors.get(id);
      if (!editor || editor.win.webContents !== event.sender) return;
      const entry = this.shelf.find(id);
      if (!entry) return;
      switch (message.action) {
        case 'copy': this.shelf.copy(id); break;
        case 'save': {
          const state = this.shelf.saveState(entry);
          if (state.saved && state.savedPath) shell.showItemInFolder(state.savedPath);
          else this.shelf.save(id);
          break;
        }
        case 'pipe': this.shelf.pipe(id, message.note || null); break;
        case 'share': this.shelf.share(id, message.point ? this.screenPoint(editor.win, message.point) : null); break;
        case 'trim': this.trim(id, message); break;
        case 'revert': this.shelf.revertToOriginal(id); break;
        case 'external': shell.openPath(entry.path); break;
        case 'close': editor.win.close(); break;
        case 'quit': this.onQuit(); break;
        default: break;
      }
    });
  }

  get isTrimming() {
    return [...this.editors.values()].some((e) => e.trimming);
  }

  serialize(entry) {
    return {
      id: entry.id,
      src: `${pathToFileURL(entry.path).href}?v=${encodeURIComponent(entry.path.length + ':' + (entry.duration || 0))}`,
      path: entry.path,
      pixelSize: entry.pixelSize,
      duration: entry.duration,
      isTrimmed: entry.isTrimmed,
      canRevert: entry.isTrimmed && entry.path !== entry.original.path,
      copied: this.shelf.copied.has(entry.id),
      save: this.shelf.saveState(entry),
      pipeline: this.shelf.pipelineState(entry),
      hasFFmpeg: Boolean(ffmpeg.ffmpegPath())
    };
  }

  open(entry, startTrimming) {
    let editor = this.editors.get(entry.id);
    if (editor && !editor.win.isDestroyed()) {
      this.sync(entry.id);
      if (startTrimming) editor.ready.then(() => editor.win.webContents.send('frame:preview-enter-trim'));
      if (!editor.hiddenForCapture) {
        editor.win.show();
        editor.win.focus();
      }
      return;
    }
    const display = screen.getAllDisplays().find((d) => d.id === entry.displayId) || screen.getPrimaryDisplay();
    const frame = previewWindowFrame(entry.pixelSize, display.workArea);
    const win = new BrowserWindow({
      ...frame,
      minWidth: 680,
      minHeight: 500,
      show: false,
      title: 'Frame Preview',
      icon: ICON,
      backgroundColor: '#0e1114',
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#121519', symbolColor: '#c9d1d9', height: 46 },
      webPreferences: { preload: PRELOAD, spellcheck: false, autoplayPolicy: 'no-user-gesture-required' }
    });
    win.setMenu(null);
    win.setContentProtection(true);
    editor = { win, ready: null, trimming: false, hiddenForCapture: false };
    editor.ready = win.loadFile(path.join(UI, 'preview.html')).then(() => {
      if (win.isDestroyed()) return;
      win.webContents.send('frame:preview-item', { ...this.serialize(entry), startTrimming: Boolean(startTrimming) });
      win.show();
      win.focus();
    }).catch(() => {});
    win.on('closed', () => {
      if (this.editors.get(entry.id) === editor) this.editors.delete(entry.id);
      if (editor.trimming) {
        editor.trimming = false;
        this.onBusyChanged();
      }
    });
    this.editors.set(entry.id, editor);
  }

  sync(id) {
    const editor = this.editors.get(id);
    const entry = this.shelf && this.shelf.find(id);
    if (!editor || !entry || editor.win.isDestroyed()) return;
    editor.ready.then(() => {
      if (!editor.win.isDestroyed()) editor.win.webContents.send('frame:preview-item', this.serialize(entry));
    });
  }

  close(id) {
    const editor = this.editors.get(id);
    if (editor && !editor.win.isDestroyed()) editor.win.destroy();
    this.editors.delete(id);
  }

  hideAll() {
    for (const editor of this.editors.values()) {
      if (editor.win.isDestroyed() || !editor.win.isVisible()) continue;
      editor.hiddenForCapture = true;
      editor.win.webContents.send('frame:preview-pause');
      editor.win.hide();
    }
  }

  restoreAll() {
    for (const editor of this.editors.values()) {
      if (editor.win.isDestroyed() || !editor.hiddenForCapture) continue;
      editor.hiddenForCapture = false;
      editor.win.showInactive();
    }
  }

  async trim(id, { start, end, andSave = false, andPipe = false, note = null }) {
    const editor = this.editors.get(id);
    const entry = this.shelf.find(id);
    if (!editor || !entry || editor.trimming) return;
    editor.trimming = true;
    this.onBusyChanged();
    const send = (channel, payload) => { if (!editor.win.isDestroyed()) editor.win.webContents.send(channel, payload); };
    try {
      const source = entry.path;
      const destination = trimmedPath(source, this.capturesDir);
      await ffmpeg.trim(source, destination, Number(start) || 0, Number(end) || 0, (p) => send('frame:preview-trim-progress', p));
      const duration = (await ffmpeg.probeDuration(destination)) || Math.max(0.1, end - start);
      const thumbnail = await ffmpeg.firstFramePNG(destination, path.join(this.thumbsDir, `${crypto.randomUUID()}.png`));
      editor.trimming = false;
      this.onBusyChanged();
      this.shelf.applyTrimmedMedia(id, { path: destination, thumbnail, pixelSize: entry.pixelSize, duration });
      send('frame:preview-trim-done');
      if (andSave) this.shelf.save(id);
      if (andPipe) this.shelf.pipe(id, note);
    } catch (error) {
      editor.trimming = false;
      this.onBusyChanged();
      send('frame:preview-trim-error', error.message);
    }
  }

  screenPoint(win, point) {
    const bounds = win.getContentBounds();
    return screen.dipToScreenPoint({ x: bounds.x + point.x, y: bounds.y + point.y });
  }
}

module.exports = { VideoEditors };
