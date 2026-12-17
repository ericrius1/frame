'use strict';
// Frame for Windows. Ported from the native Mac app (AppKit/ScreenCaptureKit) with the
// same flow: Ctrl+Shift+4 drags out a PNG screenshot, Ctrl+Shift+R records an MP4, and
// captures stack up as cards in a bottom corner until dismissed.
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, dialog, shell, screen, nativeImage } = require('electron');
const { Settings, AUDIO_MODES } = require('./settings');
const { SelectionController } = require('./selection');
const { Recorder } = require('./recorder');
const { Shelf } = require('./shelf');
const { VideoEditors } = require('./videoEditor');
const { screenshot } = require('./capture');
const { controlPanelFrame, inflate } = require('./geometry');
const pipeline = require('./pipeline');
const ffmpeg = require('./ffmpeg');

const APP_ID = 'dev.frame.capture';
const UI = path.join(__dirname, '..', 'ui');
const ASSETS = path.join(__dirname, '..', '..', 'assets');
const PRELOAD = path.join(__dirname, '..', 'preload.js');
const SHORTCUTS = { screenshot: 'CommandOrControl+Shift+4', recording: 'CommandOrControl+Shift+R' };
const AUDIO_TITLES = { none: 'None', microphone: 'Microphone', system: 'System audio', both: 'Microphone + system' };

// FRAME_SELFTEST=<folder> runs src/main/selftest.js against an isolated profile.
const SELFTEST = process.env.FRAME_SELFTEST || null;
if (SELFTEST) app.setPath('userData', path.join(SELFTEST, 'userData'));

app.setAppUserModelId(APP_ID);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

const state = {
  isSelecting: false,
  isStarting: false,
  isRecording: false,
  isFinalizing: false,
  selectedRegion: null,
  startedAt: null,
  notice: null,
  shortcuts: { screenshot: false, recording: false },
  pipelineHealth: { status: 'idle' }
};

let settings;
let selection;
let recorder;
let shelf;
let editors;
let tray;
let dashboard = null;
let settingsWindow = null;
let controls = null;
let outline = null;
let elapsedTimer = null;
let hiddenDashboard = false;
let hiddenSettings = false;
let quitAfterStop = false;
let allowQuit = false;

const busy = () => state.isSelecting || state.isStarting || state.isRecording || state.isFinalizing || Boolean(state.selectedRegion);
const isSaving = () => (shelf ? shelf.isSaving : false) || (editors ? editors.isTrimming : false);

function elapsedText() {
  const seconds = state.startedAt ? Math.floor((Date.now() - state.startedAt) / 1000) : 0;
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function publicState() {
  const values = settings.all();
  const config = settings.pipelineConfig;
  return {
    version: app.getVersion(),
    audioMode: values.audioMode,
    audioTitles: AUDIO_TITLES,
    isSelecting: state.isSelecting,
    isStarting: state.isStarting,
    isRecording: state.isRecording,
    isFinalizing: state.isFinalizing,
    hasSelectedRegion: Boolean(state.selectedRegion),
    busy: busy(),
    isSaving: isSaving(),
    elapsedText: elapsedText(),
    notice: state.notice,
    shortcuts: state.shortcuts,
    shortcutLabels: { screenshot: 'Ctrl ⇧ 4', recording: 'Ctrl ⇧ R' },
    previewSide: values.previewSide,
    saveDirectory: values.saveDirectoryPath,
    saveDirectoryExists: fs.existsSync(values.saveDirectoryPath),
    ffmpeg: Boolean(ffmpeg.ffmpegPath()),
    pipeline: {
      enabled: config.enabled,
      autoSendRecordings: config.autoSendRecordings,
      endpointURL: config.endpointURL,
      defaultEndpointURL: pipeline.defaults.endpointURL,
      series: config.series,
      courseDay: config.courseDay,
      suggestedSeries: pipeline.suggestedSeries,
      summary: pipeline.statusSummary(config),
      health: state.pipelineHealth
    }
  };
}

function broadcast() {
  const payload = publicState();
  for (const win of [dashboard, settingsWindow, controls]) {
    if (win && !win.isDestroyed()) win.webContents.send('frame:state', payload);
  }
  updateTray();
}

// ---------------------------------------------------------------- windows

function baseWindow(options) {
  return new BrowserWindow({
    show: false,
    icon: path.join(ASSETS, 'frame.ico'),
    backgroundColor: '#0e1014',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0e1014', symbolColor: '#c9d1d9', height: 40 },
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    ...options,
    webPreferences: { preload: PRELOAD, spellcheck: false, ...(options.webPreferences || {}) }
  });
}

function showDashboard() {
  if (!dashboard || dashboard.isDestroyed()) {
    dashboard = baseWindow({ width: 650, height: 620, title: 'Frame' });
    dashboard.setMenu(null);
    dashboard.loadFile(path.join(UI, 'dashboard.html'));
    dashboard.on('close', (event) => {
      if (allowQuit) return;
      // Like the Mac app: closing the window keeps the shortcuts running in the tray.
      event.preventDefault();
      dashboard.hide();
    });
    dashboard.once('ready-to-show', () => { dashboard.show(); dashboard.focus(); });
    return;
  }
  if (dashboard.isMinimized()) dashboard.restore();
  dashboard.show();
  dashboard.focus();
}

function showSettings() {
  if (state.isSelecting) return;
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    settingsWindow = baseWindow({ width: 560, height: 700, title: 'Frame Settings' });
    settingsWindow.setMenu(null);
    settingsWindow.loadFile(path.join(UI, 'settings.html'));
    settingsWindow.once('ready-to-show', () => { settingsWindow.show(); settingsWindow.focus(); });
    settingsWindow.on('closed', () => { settingsWindow = null; });
    return;
  }
  settingsWindow.show();
  settingsWindow.focus();
}

function showRecordingControls(region) {
  const display = region.display;
  const global = {
    x: display.bounds.x + region.rect.x, y: display.bounds.y + region.rect.y,
    width: region.rect.width, height: region.rect.height
  };
  outline = new BrowserWindow({
    ...inflate(global, 3),
    frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: false,
    skipTaskbar: true, focusable: false, hasShadow: false, show: false, alwaysOnTop: true, thickFrame: false,
    enableLargerThanScreen: true,
    webPreferences: { preload: PRELOAD }
  });
  outline.setAlwaysOnTop(true, 'floating');
  outline.setIgnoreMouseEvents(true);
  outline.setContentProtection(true);
  outline.loadFile(path.join(UI, 'outline.html'));
  outline.once('ready-to-show', () => outline && !outline.isDestroyed() && outline.showInactive());

  const size = { width: 440, height: 82 };
  controls = new BrowserWindow({
    ...controlPanelFrame(global, display.workArea, size),
    frame: false, transparent: true, backgroundColor: '#00000000', resizable: false, movable: true,
    skipTaskbar: true, focusable: true, hasShadow: false, show: false, alwaysOnTop: true, thickFrame: false,
    title: 'Frame recording',
    webPreferences: { preload: PRELOAD }
  });
  controls.setAlwaysOnTop(true, 'pop-up-menu');
  controls.setContentProtection(true);
  controls.setMenu(null);
  controls.loadFile(path.join(UI, 'controls.html'));
  controls.once('ready-to-show', () => {
    if (!controls || controls.isDestroyed()) return;
    controls.webContents.send('frame:state', publicState());
    controls.show();
    controls.focus();
  });
}

function resizeControls() {
  const region = state.selectedRegion;
  if (!controls || controls.isDestroyed() || !region) return;
  const display = region.display;
  const global = {
    x: display.bounds.x + region.rect.x, y: display.bounds.y + region.rect.y,
    width: region.rect.width, height: region.rect.height
  };
  const size = { width: state.isRecording || state.isFinalizing ? 282 : 440, height: 82 };
  controls.setBounds(controlPanelFrame(global, display.workArea, size));
}

function closeRecordingWindows() {
  for (const win of [controls, outline]) if (win && !win.isDestroyed()) win.destroy();
  controls = null;
  outline = null;
}

// ---------------------------------------------------------------- capture flow

function beginCapture(kind) {
  if (busy()) { shell.beep(); return; }
  selectCaptureArea(kind);
}

async function selectCaptureArea(kind) {
  state.notice = null;
  hiddenDashboard = Boolean(dashboard && !dashboard.isDestroyed() && dashboard.isVisible());
  hiddenSettings = Boolean(settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible());
  if (hiddenDashboard) dashboard.hide();
  if (hiddenSettings) settingsWindow.hide();
  shelf.hideForCapture();
  state.isSelecting = true;
  broadcast();
  const region = await selection.select(kind);
  state.isSelecting = false;
  if (!region) {
    broadcast();
    restoreAfterCancel();
    return;
  }
  if (kind === 'recording') {
    state.selectedRegion = region;
    broadcast();
    showRecordingControls(region);
    return;
  }
  state.isStarting = true;
  broadcast();
  try {
    await new Promise((r) => setTimeout(r, 140));
    const item = await screenshot(region, paths.captures, paths.thumbs);
    state.isStarting = false;
    shelf.show(item, region.displayId);
    hiddenDashboard = false;
    hiddenSettings = false;
  } catch (error) {
    state.isStarting = false;
    restoreAfterCancel();
    presentError(error);
  }
  broadcast();
}

function restoreAfterCancel() {
  shelf.restoreAfterCapture();
  if (hiddenDashboard && dashboard && !dashboard.isDestroyed()) dashboard.show();
  if (hiddenSettings && settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.show();
  hiddenDashboard = false;
  hiddenSettings = false;
}

function toggleRecording() {
  if (state.isFinalizing) return;
  if (state.isRecording) stopRecording();
  else if (state.selectedRegion && !state.isStarting) startSelectedRecording();
  else if (!busy()) beginCapture('recording');
}

async function startSelectedRecording() {
  const region = state.selectedRegion;
  if (!region || state.isStarting || state.isRecording || state.isFinalizing) return;
  state.isStarting = true;
  broadcast();
  try {
    await recorder.start(region, settings.get('audioMode'));
    state.isStarting = false;
    state.isRecording = true;
    state.startedAt = Date.now();
    clearInterval(elapsedTimer);
    elapsedTimer = setInterval(broadcast, 250);
    resizeControls();
    broadcast();
    if (quitAfterStop) stopRecording();
  } catch (error) {
    state.isStarting = false;
    cancelSelectedRecording();
    cancelPendingQuit();
    presentError(error);
  }
}

async function stopRecording() {
  if (!state.isRecording || state.isFinalizing) return;
  state.isRecording = false;
  state.isFinalizing = true;
  clearInterval(elapsedTimer);
  elapsedTimer = null;
  if (outline && !outline.isDestroyed()) outline.hide();
  resizeControls();
  broadcast();
  const displayId = state.selectedRegion ? state.selectedRegion.displayId : null;
  try {
    const item = await recorder.stop();
    resetRecordingUI();
    shelf.show(item, displayId, { autoPipe: true });
    if (item.audioNote) {
      state.notice = `The last recording was saved without audio. ${item.audioNote}`;
      broadcast();
    }
    finishPendingQuitIfReady();
  } catch (error) {
    resetRecordingUI();
    shelf.restoreAfterCapture();
    cancelPendingQuit();
    presentError(error);
  }
}

function resetRecordingUI() {
  clearInterval(elapsedTimer);
  elapsedTimer = null;
  state.startedAt = null;
  state.isRecording = false;
  state.isFinalizing = false;
  state.isStarting = false;
  state.selectedRegion = null;
  closeRecordingWindows();
  hiddenDashboard = false;
  hiddenSettings = false;
  broadcast();
}

function cancelSelectedRecording() {
  if (state.isStarting || state.isRecording || state.isFinalizing) return;
  state.selectedRegion = null;
  closeRecordingWindows();
  restoreAfterCancel();
  broadcast();
}

function recordingFailed(error) {
  resetRecordingUI();
  shelf.restoreAfterCapture();
  cancelPendingQuit();
  presentError(error);
}

function presentError(error) {
  state.notice = error.message || String(error);
  broadcast();
  showDashboard();
  const show = () => dialog.showMessageBox(dashboard, {
    type: 'error', title: 'Frame', message: 'Frame couldn’t finish that capture', detail: state.notice, buttons: ['OK']
  });
  if (dashboard.isVisible()) show(); else dashboard.once('show', show);
}

// ---------------------------------------------------------------- quit

function requestQuit() {
  app.quit();
}

function cancelPendingQuit() {
  quitAfterStop = false;
}

function finishPendingQuitIfReady() {
  if (!quitAfterStop || state.isRecording || state.isFinalizing || state.isStarting || isSaving()) return;
  quitAfterStop = false;
  allowQuit = true;
  app.quit();
}

// ---------------------------------------------------------------- shortcuts & tray

function registerShortcuts() {
  for (const accelerator of Object.values(SHORTCUTS)) {
    try { globalShortcut.unregister(accelerator); } catch { /* not registered */ }
  }
  state.shortcuts.screenshot = globalShortcut.register(SHORTCUTS.screenshot, () => beginCapture('screenshot'));
  state.shortcuts.recording = globalShortcut.register(SHORTCUTS.recording, () => toggleRecording());
  broadcast();
}

function setPipeline(patch) {
  settings.set(patch);
}

function toggleAutoPipe() {
  if (!settings.get('pipelineEnabled')) setPipeline({ pipelineEnabled: true, pipelineAutoSendRecordings: true });
  else setPipeline({ pipelineAutoSendRecordings: !settings.get('pipelineAutoSendRecordings') });
}

async function testPipeline() {
  state.pipelineHealth = { status: 'checking' };
  broadcast();
  state.pipelineHealth = await pipeline.testConnection(settings.get('pipelineEndpointURL'));
  broadcast();
}

function healthLine() {
  const summary = pipeline.statusSummary(settings.pipelineConfig);
  const health = state.pipelineHealth;
  if (health.status === 'reachable') return `${summary} · Connected (${health.latencyMs} ms)`;
  if (health.status === 'unreachable') return `${summary} · Offline`;
  if (health.status === 'checking') return `${summary} · Testing…`;
  return summary;
}

function buildTrayMenu() {
  const values = settings.all();
  const autoPipe = values.pipelineEnabled && values.pipelineAutoSendRecordings;
  const recordingLocked = state.isRecording || state.isStarting || state.isFinalizing;
  return Menu.buildFromTemplate([
    { label: 'Capture area', accelerator: 'Ctrl+Shift+4', registerAccelerator: false, enabled: !busy(), click: () => beginCapture('screenshot') },
    { label: state.isRecording ? 'Stop recording' : 'Record area', accelerator: 'Ctrl+Shift+R', registerAccelerator: false,
      enabled: !busy() || state.isRecording, click: () => toggleRecording() },
    { label: 'Recording audio', submenu: AUDIO_MODES.map((mode) => ({
      label: AUDIO_TITLES[mode], type: 'radio', checked: values.audioMode === mode, enabled: !recordingLocked,
      click: () => settings.set({ audioMode: mode })
    })) },
    { type: 'separator' },
    { label: 'Auto-Pipe Recordings', type: 'checkbox', checked: autoPipe, click: toggleAutoPipe },
    { label: 'Media Pipeline', submenu: [
      { label: healthLine(), enabled: false },
      { type: 'separator' },
      { label: 'Enable Media Pipeline', type: 'checkbox', checked: values.pipelineEnabled,
        click: () => setPipeline({ pipelineEnabled: !values.pipelineEnabled }) },
      { label: 'Auto-Pipe Finished Recordings', type: 'checkbox', checked: autoPipe, click: toggleAutoPipe },
      { type: 'separator' },
      { label: `Series (${values.pipelineSeries || 'None'})`, submenu: pipeline.suggestedSeries.map((preset) => ({
        label: preset, type: 'radio', checked: values.pipelineSeries === preset, click: () => setPipeline({ pipelineSeries: preset })
      })) },
      { label: `Course Day (${values.pipelineCourseDay ? `Day ${values.pipelineCourseDay}` : 'None'})`, submenu: [
        { label: 'None', type: 'radio', checked: !values.pipelineCourseDay, click: () => setPipeline({ pipelineCourseDay: '' }) },
        ...[1, 2, 3, 4, 5].map((day) => ({
          label: `Day ${day}`, type: 'radio', checked: values.pipelineCourseDay === String(day),
          click: () => setPipeline({ pipelineCourseDay: String(day) })
        }))
      ] },
      { type: 'separator' },
      { label: 'Test Pipeline Connection', click: testPipeline },
      { label: 'Pipeline Settings…', click: showSettings }
    ] },
    { type: 'separator' },
    { label: 'Open Frame…', click: showDashboard },
    { label: 'Settings…', accelerator: 'Ctrl+,', registerAccelerator: false, click: showSettings },
    { type: 'separator' },
    { label: 'Quit Frame', click: requestQuit }
  ]);
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const recording = state.isRecording;
  const wanted = recording ? 'recording' : 'idle';
  if (tray.frameIcon !== wanted) {
    tray.setImage(path.join(ASSETS, recording ? 'tray-recording.ico' : 'tray.ico'));
    tray.frameIcon = wanted;
  }
  tray.setToolTip(recording ? `Frame — recording ${elapsedText()}. Ctrl+Shift+R to stop.`
    : (state.isFinalizing ? 'Frame — saving recording…' : 'Frame — screenshots & recordings'));
}

function createTray() {
  tray = new Tray(path.join(ASSETS, 'tray.ico'));
  tray.frameIcon = 'idle';
  tray.on('click', () => showDashboard());
  tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
  updateTray();
}

// ---------------------------------------------------------------- IPC

function registerIPC() {
  ipcMain.handle('frame:get-state', () => publicState());
  ipcMain.on('frame:command', (event, name, arg) => {
    switch (name) {
      case 'screenshot': beginCapture('screenshot'); break;
      case 'toggle-recording': toggleRecording(); break;
      case 'start-recording': startSelectedRecording(); break;
      case 'stop-recording': stopRecording(); break;
      case 'cancel-recording': cancelSelectedRecording(); break;
      case 'set-audio': if (AUDIO_MODES.includes(arg) && !state.isRecording && !state.isStarting) settings.set({ audioMode: arg }); break;
      case 'audio-menu': {
        const win = BrowserWindow.fromWebContents(event.sender);
        const values = settings.all();
        Menu.buildFromTemplate(AUDIO_MODES.map((mode) => ({
          label: AUDIO_TITLES[mode], type: 'radio', checked: values.audioMode === mode,
          click: () => settings.set({ audioMode: mode })
        }))).popup({ window: win, x: Math.round(arg?.x || 0), y: Math.round(arg?.y || 0) });
        break;
      }
      case 'settings': showSettings(); break;
      case 'dashboard': showDashboard(); break;
      case 'quit': requestQuit(); break;
      case 'refresh-shortcuts': registerShortcuts(); break;
      case 'open-save-folder': {
        const dir = settings.get('saveDirectoryPath');
        fs.mkdirSync(dir, { recursive: true });
        shell.openPath(dir);
        break;
      }
      case 'choose-save-folder': {
        const win = BrowserWindow.fromWebContents(event.sender);
        dialog.showOpenDialog(win, {
          title: 'Select Frame save folder',
          buttonLabel: 'Choose Folder',
          defaultPath: settings.get('saveDirectoryPath'),
          properties: ['openDirectory', 'createDirectory', 'promptToCreate']
        }).then(({ canceled, filePaths }) => {
          if (!canceled && filePaths[0]) settings.set({ saveDirectoryPath: filePaths[0] });
        });
        break;
      }
      case 'set-setting': {
        const allowed = ['previewSide', 'pipelineEnabled', 'pipelineEndpointURL', 'pipelineAutoSendRecordings', 'pipelineSeries', 'pipelineCourseDay'];
        if (arg && allowed.includes(arg.key)) {
          settings.set({ [arg.key]: arg.value });
          if (arg.key === 'pipelineEndpointURL') state.pipelineHealth = { status: 'idle' };
        }
        break;
      }
      case 'reset-endpoint': settings.set({ pipelineEndpointURL: pipeline.defaults.endpointURL }); state.pipelineHealth = { status: 'idle' }; broadcast(); break;
      case 'test-pipeline': testPipeline(); break;
      case 'close-window': { const win = BrowserWindow.fromWebContents(event.sender); if (win) win.close(); break; }
      default: break;
    }
  });
}

// ---------------------------------------------------------------- startup

const paths = {};

/**
 * Installed builds keep a Start Menu shortcut carrying Frame's AppUserModelID, so the
 * taskbar pin and the running window share one button, name and icon.
 */
function ensureStartMenuShortcut() {
  if (!app.isPackaged || SELFTEST) return;
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Frame.lnk');
  const options = {
    target: process.execPath,
    cwd: path.dirname(process.execPath),
    appUserModelId: APP_ID,
    icon: process.execPath,
    iconIndex: 0,
    description: 'Area screenshots and screen recordings'
  };
  try {
    let current = null;
    try { current = shell.readShortcutLink(link); } catch { current = null; }
    const upToDate = current && current.target.toLowerCase() === process.execPath.toLowerCase() && current.appUserModelId === APP_ID;
    if (!upToDate) shell.writeShortcutLink(link, current ? 'replace' : 'create', options);
  } catch {
    // A missing shortcut only affects pinning; Frame itself works.
  }
}

function cleanThumbnails(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
  fs.mkdirSync(dir, { recursive: true });
}

app.whenReady().then(() => {
  paths.captures = path.join(app.getPath('userData'), 'Captures');
  paths.thumbs = path.join(app.getPath('userData'), 'Thumbnails');
  fs.mkdirSync(paths.captures, { recursive: true });
  cleanThumbnails(paths.thumbs);

  settings = new Settings(app.getPath('userData'), app.getPath('pictures'));
  settings.on('change', () => broadcast());
  selection = new SelectionController();
  recorder = new Recorder({ capturesDir: paths.captures, thumbsDir: paths.thumbs });
  recorder.on('failed', recordingFailed);
  editors = new VideoEditors({
    capturesDir: paths.captures,
    thumbsDir: paths.thumbs,
    onBusyChanged: () => { broadcast(); finishPendingQuitIfReady(); },
    onQuit: requestQuit
  });
  shelf = new Shelf({
    settings,
    onOpenSettings: showSettings,
    onBusyChanged: () => { broadcast(); finishPendingQuitIfReady(); },
    openVideo: (entry, trim) => editors.open(entry, trim),
    syncVideo: (id) => editors.sync(id),
    closeVideo: (id) => editors.close(id),
    hideVideos: () => editors.hideAll(),
    restoreVideos: () => editors.restoreAll()
  });
  editors.shelf = shelf;

  ensureStartMenuShortcut();
  registerIPC();
  createTray();
  registerShortcuts();
  showDashboard();
  setTimeout(() => { selection.prewarm(); recorder.ensureWindow(); }, 1200);

  if (SELFTEST) {
    require('./selftest').run({
      state, settings, selection, recorder, shelf, editors, paths,
      windows: () => ({ dashboard, settingsWindow, controls, outline }),
      showSettings, showRecordingControls, startSelectedRecording, stopRecording,
      quit: () => { allowQuit = true; app.quit(); }
    });
  }
});

app.on('second-instance', () => showDashboard());
app.on('window-all-closed', () => { /* keep running in the tray */ });

app.on('before-quit', (event) => {
  if (allowQuit) return;
  selection && selection.cancel();
  if (state.selectedRegion && !state.isStarting && !state.isRecording && !state.isFinalizing) cancelSelectedRecording();
  if (state.isRecording || state.isFinalizing || state.isStarting || isSaving()) {
    event.preventDefault();
    quitAfterStop = true;
    if (state.isRecording) stopRecording();
    return;
  }
  allowQuit = true;
});

app.on('will-quit', () => globalShortcut.unregisterAll());

module.exports = { publicState };
