'use strict';
// Capture cards. Each display gets one floating, transparent "shelf" window in its
// bottom-left or bottom-right corner (Settings → Capture previews). Newest card sits
// nearest the corner; cards stay until dismissed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { BrowserWindow, screen, ipcMain, clipboard, ClipboardItem, nativeImage, shell, dialog } = require('electron');
const { PreviewStackLayout } = require('./geometry');
const { saveCopy } = require('./captureFiles');
const pipeline = require('./pipeline');
const winshell = require('./winshell');

const UI = path.join(__dirname, '..', 'ui');
const PRELOAD = path.join(__dirname, '..', 'preload.js');

function fileURL(file) {
  return file ? pathToFileURL(file).href : null;
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

class Shelf {
  constructor({ settings, onOpenSettings, onBusyChanged, openVideo, syncVideo, closeVideo, hideVideos, restoreVideos }) {
    this.settings = settings;
    this.onOpenSettings = onOpenSettings;
    this.onBusyChanged = onBusyChanged || (() => {});
    this.openVideo = openVideo;
    this.syncVideo = syncVideo;
    this.closeVideo = closeVideo;
    this.hideVideos = hideVideos;
    this.restoreVideos = restoreVideos;
    this.entries = []; // newest first
    this.shelves = new Map(); // displayId -> { win, activeId, ready }
    this.saving = new Set();
    this.piping = new Set();
    this.hiddenForCapture = false;
    this.copied = new Set();

    settings.on('change', (keys) => {
      if (keys.includes('previewSide')) this.layout({ resetScroll: false });
      if (keys.includes('saveDirectoryPath')) this.render();
    });
    const relayout = () => this.layout({ resetScroll: false });
    screen.on('display-metrics-changed', relayout);
    screen.on('display-added', relayout);
    screen.on('display-removed', relayout);

    const fromSender = (event) => [...this.shelves.entries()].find(([, s]) => s.win.webContents === event.sender);
    ipcMain.on('frame:shelf-action', (event, { action, id, point } = {}) => {
      const found = fromSender(event);
      if (found && id) {
        found[1].activeId = id;
      }
      const targetID = id || (found && found[1].activeId);
      if (!targetID) return;
      switch (action) {
        case 'activate': this.render(); break;
        case 'copy': this.copy(targetID); break;
        case 'save': this.save(targetID); break;
        case 'pipe': this.pipe(targetID); break;
        case 'share': this.share(targetID, point && found ? this.screenPoint(found[1].win, point) : null); break;
        case 'open': this.open(targetID, false); break;
        case 'trim': this.open(targetID, true); break;
        case 'dismiss': this.dismiss(targetID); break;
        default: break;
      }
    });
    ipcMain.on('frame:shelf-ignore-mouse', (event, ignore) => {
      const found = fromSender(event);
      if (!found) return;
      const { win } = found[1];
      if (ignore) win.setIgnoreMouseEvents(true, { forward: true });
      else win.setIgnoreMouseEvents(false);
    });
    ipcMain.on('frame:shelf-drag', (event, id) => {
      const entry = this.find(id);
      if (!entry || !fs.existsSync(entry.path)) return;
      let icon = entry.thumbnail ? nativeImage.createFromPath(entry.thumbnail) : nativeImage.createEmpty();
      if (!icon.isEmpty()) icon = icon.resize({ width: 160 });
      if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'assets', 'frame-256.png')).resize({ width: 64 });
      event.sender.startDrag({ file: entry.path, icon });
    });
  }

  get isSaving() { return this.saving.size > 0; }

  find(id) { return this.entries.find((e) => e.id === id); }

  show(item, displayId, { autoPipe = false } = {}) {
    const displays = screen.getAllDisplays();
    const target = displays.find((d) => d.id === displayId)
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const entry = {
      id: crypto.randomUUID(),
      kind: item.kind,
      path: item.path,
      thumbnail: item.thumbnail,
      pixelSize: item.pixelSize,
      duration: item.duration,
      isTrimmed: false,
      createdAt: Date.now(),
      displayId: target.id,
      savedDir: null,
      savedPath: null,
      pipelineStates: new Map()
    };
    entry.original = { path: item.path, thumbnail: item.thumbnail, pixelSize: item.pixelSize, duration: item.duration };
    this.entries.unshift(entry);
    this.hiddenForCapture = false;
    const shelf = this.shelfFor(target.id);
    shelf.activeId = entry.id;
    this.layout({ resetScroll: true, resetDisplayID: target.id });
    if (autoPipe && entry.kind === 'recording' && pipeline.shouldAutoSend(this.settings.pipelineConfig)) {
      this.pipe(entry.id);
    }
    return entry.id;
  }

  shelfFor(displayId) {
    let shelf = this.shelves.get(displayId);
    if (shelf && !shelf.win.isDestroyed()) return shelf;
    const win = new BrowserWindow({
      width: PreviewStackLayout.cardSize.width + 2 * PreviewStackLayout.shadowPad,
      height: PreviewStackLayout.cardSize.height + 2 * PreviewStackLayout.shadowPad,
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
      title: 'Frame captures',
      webPreferences: { preload: PRELOAD, spellcheck: false }
    });
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setMenu(null);
    shelf = { win, activeId: null, ready: null };
    shelf.ready = win.loadFile(path.join(UI, 'shelf.html')).catch(() => {});
    win.on('closed', () => {
      if (this.shelves.get(displayId) === shelf) this.shelves.delete(displayId);
    });
    this.shelves.set(displayId, shelf);
    return shelf;
  }

  layout({ resetScroll = false, resetDisplayID = null } = {}) {
    const displays = screen.getAllDisplays();
    const fallback = screen.getPrimaryDisplay();
    const connected = new Set(displays.map((d) => d.id));
    for (const entry of this.entries) {
      if (!connected.has(entry.displayId)) entry.displayId = fallback.id;
    }
    const groups = new Map();
    for (const entry of this.entries) {
      if (!groups.has(entry.displayId)) groups.set(entry.displayId, []);
      groups.get(entry.displayId).push(entry);
    }
    for (const [id, shelf] of [...this.shelves.entries()]) {
      if (!groups.has(id)) {
        this.shelves.delete(id);
        if (!shelf.win.isDestroyed()) shelf.win.destroy();
      }
    }
    const side = this.settings.get('previewSide');
    for (const [displayId, cards] of groups) {
      const display = displays.find((d) => d.id === displayId) || fallback;
      const shelf = this.shelfFor(displayId);
      if (!cards.some((c) => c.id === shelf.activeId)) shelf.activeId = cards[0].id;
      const frame = PreviewStackLayout.panelFrame(display.workArea, cards.length, side);
      shelf.win.setBounds(frame.window);
      const reset = resetScroll && (resetDisplayID == null || resetDisplayID === displayId);
      shelf.ready.then(() => {
        if (shelf.win.isDestroyed()) return;
        shelf.win.webContents.send('frame:shelf-update', this.serialize(cards, shelf, side, reset));
        if (!this.hiddenForCapture && !shelf.win.isVisible()) shelf.win.showInactive();
      });
      if (!this.hiddenForCapture && shelf.win.isVisible()) shelf.win.moveTop();
    }
  }

  /** Re-send card state without moving windows. */
  render() {
    const side = this.settings.get('previewSide');
    for (const [displayId, shelf] of this.shelves) {
      const cards = this.entries.filter((e) => e.displayId === displayId);
      shelf.ready.then(() => {
        if (!shelf.win.isDestroyed()) shelf.win.webContents.send('frame:shelf-update', this.serialize(cards, shelf, side, false));
      });
    }
  }

  saveState(entry) {
    const directory = this.settings.get('saveDirectoryPath');
    const saving = this.saving.has(entry.id);
    const saved = entry.savedDir === directory && entry.savedPath && fs.existsSync(entry.savedPath);
    return {
      saving,
      saved: Boolean(saved),
      savedPath: saved ? entry.savedPath : null,
      label: saving ? 'Saving…' : (saved ? 'Saved' : 'Save'),
      tooltip: saved ? `Saved to ${entry.savedPath}` : `Save to ${directory} (Ctrl+S)`
    };
  }

  pipelineState(entry) {
    return entry.pipelineStates.get(entry.path) || { status: 'idle' };
  }

  serialize(cards, shelf, side, resetScroll) {
    return {
      side,
      resetScroll,
      activeId: shelf.activeId,
      cards: cards.map((entry) => {
        let detail = `${entry.kind === 'screenshot' ? 'PNG' : 'MP4'}  ·  ${entry.pixelSize.width} × ${entry.pixelSize.height}`;
        if (entry.duration) detail += `  ·  ${formatDuration(entry.duration)}`;
        return {
          id: entry.id,
          kind: entry.kind,
          title: entry.kind === 'screenshot' ? 'SCREENSHOT' : (entry.isTrimmed ? 'RECORDING · TRIMMED' : 'RECORDING'),
          detail,
          thumbnail: fileURL(entry.thumbnail),
          copied: this.copied.has(entry.id),
          save: this.saveState(entry),
          pipeline: this.pipelineState(entry)
        };
      })
    };
  }

  hideForCapture() {
    this.hiddenForCapture = true;
    for (const shelf of this.shelves.values()) if (!shelf.win.isDestroyed()) shelf.win.hide();
    this.hideVideos();
  }

  restoreAfterCapture() {
    this.hiddenForCapture = false;
    this.layout({ resetScroll: false });
    this.restoreVideos();
  }

  dismiss(id) {
    const index = this.entries.findIndex((e) => e.id === id);
    if (index < 0) return;
    const entry = this.entries[index];
    this.closeVideo(id);
    const neighbors = this.entries.filter((e) => e.displayId === entry.displayId);
    const shelf = this.shelves.get(entry.displayId);
    if (shelf && shelf.activeId === id) {
      const position = neighbors.findIndex((e) => e.id === id);
      shelf.activeId = position + 1 < neighbors.length ? neighbors[position + 1].id : (position > 0 ? neighbors[position - 1].id : null);
    }
    this.entries.splice(index, 1);
    this.layout({ resetScroll: false });
  }

  async copy(id) {
    const entry = this.find(id);
    if (!entry) return;
    try {
      if (entry.kind === 'screenshot') {
        const png = await fs.promises.readFile(entry.path);
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      } else {
        await winshell.copyFiles([entry.path]);
      }
      this.copied.add(id);
      this.render();
      this.syncVideo(id);
      setTimeout(() => { this.copied.delete(id); this.render(); this.syncVideo(id); }, 1800);
    } catch (error) {
      dialog.showErrorBox('Frame couldn’t copy that capture', error.message);
    }
  }

  async save(id) {
    const entry = this.find(id);
    if (!entry || this.saving.has(id)) return;
    const directory = this.settings.get('saveDirectoryPath');
    if (entry.savedDir === directory && entry.savedPath && fs.existsSync(entry.savedPath)) return;
    this.saving.add(id);
    this.render();
    this.syncVideo(id);
    this.onBusyChanged();
    const source = entry.path;
    try {
      const destination = await saveCopy(source, directory);
      const current = this.find(id);
      if (current && current.path === source) {
        current.savedDir = directory;
        current.savedPath = destination;
      }
    } catch (error) {
      const shelf = this.shelves.get(entry.displayId);
      const options = {
        type: 'warning',
        title: 'Frame',
        message: 'The capture couldn’t be saved.',
        detail: `Couldn’t save to ${directory}.\n\n${error.message}\n\nYou can change the save folder in Settings.`,
        buttons: ['OK', 'Settings…'],
        defaultId: 0,
        cancelId: 0
      };
      const parent = shelf && !shelf.win.isDestroyed() && shelf.win.isVisible() ? shelf.win : undefined;
      dialog.showMessageBox(parent, options).then(({ response }) => {
        if (response === 1) this.onOpenSettings();
      });
    } finally {
      this.saving.delete(id);
      this.render();
      this.syncVideo(id);
      this.onBusyChanged();
    }
  }

  async pipe(id, notes = null, title = null) {
    const entry = this.find(id);
    if (!entry) return;
    const target = entry.path;
    if (this.piping.has(target)) return;
    this.piping.add(target);
    entry.pipelineStates.set(target, { status: 'uploading' });
    this.render();
    this.syncVideo(id);
    const tags = [];
    if (entry.isTrimmed) tags.push('trimmed');
    if (entry.kind === 'screenshot') tags.push('screenshot');
    try {
      const result = await pipeline.upload(target, this.settings.pipelineConfig, { title, notes, tags });
      const current = this.find(id);
      if (current) current.pipelineStates.set(target, { status: 'sent', summary: pipeline.badgeSummary(result), result });
    } catch (error) {
      const current = this.find(id);
      if (current) current.pipelineStates.set(target, { status: 'failed', message: error.message });
    } finally {
      this.piping.delete(target);
      this.render();
      this.syncVideo(id);
    }
  }

  share(id, point) {
    const entry = this.find(id);
    if (!entry) return;
    winshell.share(entry.path, point).catch((error) => dialog.showErrorBox('Frame couldn’t open Share', error.message));
  }

  open(id, startTrimming) {
    const entry = this.find(id);
    if (!entry) return;
    if (entry.kind !== 'recording') {
      if (!startTrimming) shell.openPath(entry.path);
      return;
    }
    this.openVideo(entry, startTrimming);
  }

  applyTrimmedMedia(id, result) {
    const entry = this.find(id);
    if (!entry) return;
    entry.path = result.path;
    entry.thumbnail = result.thumbnail || entry.thumbnail;
    entry.pixelSize = result.pixelSize || entry.pixelSize;
    entry.duration = result.duration;
    entry.isTrimmed = true;
    entry.savedDir = null;
    entry.savedPath = null;
    this.render();
    this.syncVideo(id);
  }

  revertToOriginal(id) {
    const entry = this.find(id);
    if (!entry) return;
    Object.assign(entry, entry.original, { isTrimmed: false, savedDir: null, savedPath: null });
    this.render();
    this.syncVideo(id);
  }

  screenPoint(win, point) {
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const dip = { x: bounds.x + point.x, y: bounds.y + point.y };
    return screen.dipToScreenPoint ? screen.dipToScreenPoint(dip) : {
      x: Math.round(dip.x * display.scaleFactor), y: Math.round(dip.y * display.scaleFactor)
    };
  }
}

module.exports = { Shelf, formatDuration };
