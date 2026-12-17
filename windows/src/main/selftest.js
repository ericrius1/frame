'use strict';
// End-to-end check of the real capture paths, run with FRAME_SELFTEST=<output folder>.
// Uses its own userData folder, puts a test pattern on screen, captures and records it,
// checks the pixels, snapshots each Frame window to PNG and writes results.json.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { BrowserWindow, screen, nativeImage, clipboard, desktopCapturer } = require('electron');
const { screenshot } = require('./capture');
const ffmpeg = require('./ffmpeg');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PATTERN = `<!doctype html><html><body style="margin:0;overflow:hidden;background:#000">
<div style="position:fixed;left:0;top:0;width:50%;height:50%;background:#ff0000"></div>
<div style="position:fixed;right:0;top:0;width:50%;height:50%;background:#00ff00"></div>
<div style="position:fixed;left:0;bottom:0;width:50%;height:50%;background:#0000ff"></div>
<div style="position:fixed;right:0;bottom:0;width:50%;height:50%;background:#ffff00"></div>
<div id="bar" style="position:fixed;top:40%;height:20%;width:8%;left:0;background:#fff"></div>
<div id="flash" style="position:fixed;left:100px;top:40px;width:60px;height:60px;background:#000"></div>
<script>const b=document.getElementById('bar');const fl=document.getElementById('flash');const t0=performance.now();
window.flashes=[];let lastSecond=-1;
(function f(t){b.style.left=(((t-t0)/2000)%1*92)+'%';
const wall=performance.timeOrigin+t;const second=Math.floor(wall/1000);const on=(wall%1000)<150;
if(on&&second!==lastSecond){lastSecond=second;window.flashes.push(wall);}
fl.style.background=on?'#fff':'#000';requestAnimationFrame(f)})(t0);</script>
</body></html>`;

function pixelReader(image) {
  const size = image.getSize();
  const bitmap = image.toBitmap(); // BGRA
  return {
    size,
    at(x, y) {
      const i = (y * size.width + x) * 4;
      return [bitmap[i + 2], bitmap[i + 1], bitmap[i]];
    }
  };
}

function cornerColors(image) {
  const r = pixelReader(image);
  const { width: w, height: h } = r.size;
  const name = ([red, green, blue]) => {
    const hi = (v) => v > 200;
    const lo = (v) => v < 60;
    if (hi(red) && lo(green) && lo(blue)) return 'red';
    if (lo(red) && hi(green) && lo(blue)) return 'green';
    if (lo(red) && lo(green) && hi(blue)) return 'blue';
    if (hi(red) && hi(green) && lo(blue)) return 'yellow';
    return `rgb(${red},${green},${blue})`;
  };
  return {
    size: r.size,
    edge: { tl: name(r.at(0, 0)), tr: name(r.at(w - 1, 0)), bl: name(r.at(0, h - 1)), br: name(r.at(w - 1, h - 1)) },
    inner: { tl: name(r.at(8, 8)), tr: name(r.at(w - 9, 8)), bl: name(r.at(8, h - 9)), br: name(r.at(w - 9, h - 9)) }
  };
}

function probe(file) {
  const ffprobe = ffmpeg.ffprobePath();
  if (!ffprobe) return null;
  const json = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]).toString());
  return {
    duration: Number(json.format.duration),
    size: Number(json.format.size),
    streams: json.streams.map((s) => ({
      type: s.codec_type, codec: s.codec_name, profile: s.profile, width: s.width, height: s.height,
      fps: s.avg_frame_rate, pix: s.pix_fmt, sampleRate: s.sample_rate, channels: s.channels
    }))
  };
}

async function run(ctx) {
  const out = process.env.FRAME_SELFTEST;
  const interactive = Boolean(process.env.FRAME_SELFTEST_INTERACTIVE);
  if (!interactive) {
    // Never take focus from whoever is using the PC while the test runs.
    BrowserWindow.prototype.focus = function focus() {};
    BrowserWindow.prototype.show = function show() { this.showInactive(); };
  }
  fs.mkdirSync(out, { recursive: true });
  const results = { started: new Date().toISOString(), steps: [] };
  const log = (name, data = {}) => {
    results.steps.push({ name, at: Date.now(), ...data });
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 2));
  };
  const snap = async (win, file) => {
    if (!win || win.isDestroyed()) return log(`snap-missing:${file}`);
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, file), image.toPNG());
    return image.getSize();
  };
  const desktop = async (file) => {
    const display = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1920, height: 1080 } });
    const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    fs.writeFileSync(path.join(out, file), source.thumbnail.toPNG());
  };

  let pattern = null;
  try {
    await wait(2500);
    const display = screen.getPrimaryDisplay();
    log('display', { bounds: display.bounds, workArea: display.workArea, scaleFactor: display.scaleFactor });
    ctx.settings.set({
      saveDirectoryPath: path.join(out, 'saved'),
      pipelineEndpointURL: process.env.FRAME_SELFTEST_ENDPOINT || '',
      pipelineAutoSendRecordings: false,
      previewSide: 'left'
    });
    log('dashboard', { size: await snap(ctx.windows().dashboard, 'dashboard.png') });

    // A known pattern at a known place on screen.
    const want = { x: display.workArea.x + 640, y: display.workArea.y + 320, width: 640, height: 360 };
    pattern = new BrowserWindow({
      ...want, frame: false, resizable: false, skipTaskbar: true, show: false, alwaysOnTop: true,
      hasShadow: false, thickFrame: false, focusable: false, backgroundColor: '#000000'
    });
    await pattern.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PATTERN)}`);
    pattern.setAlwaysOnTop(true, 'floating');
    pattern.showInactive();
    await wait(800);
    const b = pattern.getContentBounds();
    const region = {
      displayId: display.id, display,
      rect: { x: b.x - display.bounds.x, y: b.y - display.bounds.y, width: b.width, height: b.height }
    };
    log('pattern', { bounds: b });

    // Screenshot.
    let t = Date.now();
    const shot = await screenshot(region, ctx.paths.captures, ctx.paths.thumbs);
    log('screenshot', { ms: Date.now() - t, pixelSize: shot.pixelSize, check: cornerColors(nativeImage.createFromPath(shot.path)) });
    const id1 = ctx.shelf.show(shot, display.id);
    await wait(900);
    const shelfWin = () => ctx.shelf.shelves.get(display.id).win;
    log('shelf-left-1', { bounds: shelfWin().getBounds(), size: await snap(shelfWin(), 'shelf-left-1.png') });

    const shot2 = await screenshot(region, ctx.paths.captures, ctx.paths.thumbs);
    const id2 = ctx.shelf.show(shot2, display.id);
    await wait(900);
    log('shelf-left-2', { bounds: shelfWin().getBounds(), size: await snap(shelfWin(), 'shelf-left-2.png') });

    // Copy, then put back what was on the clipboard.
    let before = [];
    try { before = await clipboard.read(); } catch { before = []; }
    const beforeText = await clipboard.readText().catch(() => '');
    await ctx.shelf.copy(id2);
    const after = await clipboard.read();
    const types = after.flatMap((item) => item.types);
    let pasted = null;
    try {
      pasted = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; $i=[Windows.Forms.Clipboard]::GetImage(); if ($i) { "$($i.Width)x$($i.Height)" } else { "none" }; [Windows.Forms.Clipboard]::GetDataObject().GetFormats() -join ","']).toString().trim();
    } catch (error) { pasted = String(error.message).slice(0, 200); }
    let restored = 'cleared';
    try {
      if (before.length) { await clipboard.write(before); restored = 'items'; }
      else if (beforeText) { await clipboard.writeText(beforeText); restored = 'text'; }
      else clipboard.clear();
    } catch (error) {
      if (beforeText) { await clipboard.writeText(beforeText); restored = 'text-fallback'; }
      else restored = `failed: ${error.message}`;
    }
    log('copy', { types, windowsSees: pasted, restored, previousTypes: before.flatMap((i) => i.types) });

    await ctx.shelf.save(id2);
    await ctx.shelf.save(id2);
    log('save', { files: fs.readdirSync(path.join(out, 'saved')), card: ctx.shelf.saveState(ctx.shelf.find(id2)) });

    // Thumbnail side.
    ctx.settings.set({ previewSide: 'right' });
    await wait(900);
    log('shelf-right', { bounds: shelfWin().getBounds(), size: await snap(shelfWin(), 'shelf-right.png') });
    await desktop('desktop-right.png');
    ctx.settings.set({ previewSide: 'left' });
    await wait(600);
    log('shelf-left-again', { bounds: shelfWin().getBounds() });

    ctx.showSettings();
    await wait(1600);
    log('settings', { size: await snap(ctx.windows().settingsWindow, 'settings.png') });
    ctx.windows().settingsWindow.close();

    // Recording with system audio.
    ctx.settings.set({ audioMode: process.env.FRAME_SELFTEST_AUDIO || 'system' });
    ctx.state.selectedRegion = region;
    ctx.showRecordingControls(region);
    await wait(1400);
    log('controls-setup', { bounds: ctx.windows().controls.getBounds(), size: await snap(ctx.windows().controls, 'controls-setup.png') });
    t = Date.now();
    await ctx.startSelectedRecording();
    log('record-started', { ms: Date.now() - t, isRecording: ctx.state.isRecording });
    await wait(1200);
    log('controls-live', { bounds: ctx.windows().controls.getBounds(), size: await snap(ctx.windows().controls, 'controls-live.png') });
    await wait(2800);
    t = Date.now();
    await ctx.stopRecording();
    const rec = ctx.shelf.entries[0];
    const recProbe = probe(rec.path);
    const frameFile = path.join(out, 'recording-frame.png');
    execFileSync(ffmpeg.ffmpegPath(), ['-v', 'error', '-y', '-ss', '1.5', '-i', rec.path, '-frames:v', '1', frameFile]);
    // Video clock check: when did each on-screen flash land in the recording?
    let sync = null;
    try {
      const flashes = await pattern.webContents.executeJavaScript('window.flashes');
      const times = execFileSync(ffmpeg.ffprobePath(), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', rec.path])
        .toString().trim().split(/\r?\n/).map(Number);
      const gray = execFileSync(ffmpeg.ffmpegPath(), ['-v', 'error', '-i', rec.path, '-vf', 'crop=30:30:180:90,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
      const first = ctx.recorder.lastStats.firstFrameAt;
      const lags = [];
      for (let i = 1; i < gray.length; i += 1) {
        if (gray[i] > 128 && gray[i - 1] <= 128) {
          const wall = first + times[i] * 1000;
          const flash = flashes.reduce((best, f) => (Math.abs(f - wall) < Math.abs(best - wall) ? f : best), Infinity);
          lags.push(Math.round(wall - flash));
        }
      }
      sync = { flashes: flashes.length, detected: lags.length, lagMs: lags };
    } catch (error) {
      sync = { error: error.message };
    }
    log('recording', {
      sync,
      stopMs: Date.now() - t, stats: ctx.recorder.lastStats, gpuError: ctx.recorder.lastGPUError || null, path: rec.path, kind: rec.kind, pixelSize: rec.pixelSize, duration: rec.duration,
      probe: recProbe, frameCheck: cornerColors(nativeImage.createFromPath(frameFile))
    });
    // Copy a recording: Windows gets it as a file, like Explorer's Copy.
    const textBefore = await clipboard.readText().catch(() => '');
    await ctx.shelf.copy(rec.id);
    let dropList = null;
    try {
      dropList = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', 'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }']).toString().trim();
    } catch (error) { dropList = String(error.message).slice(0, 200); }
    if (textBefore) await clipboard.writeText(textBefore); else clipboard.clear();
    log('copy-recording', { dropList, matches: dropList === rec.path });
    await wait(800);
    log('shelf-with-recording', { size: await snap(shelfWin(), 'shelf-recording.png') });

    // Preview and trim.
    ctx.shelf.open(rec.id, false);
    await wait(2500);
    const editorWin = () => ctx.editors.editors.get(rec.id).win;
    log('preview', { bounds: editorWin().getBounds(), size: await snap(editorWin(), 'preview.png') });
    ctx.shelf.open(rec.id, true);
    await wait(2500);
    log('preview-trim', { size: await snap(editorWin(), 'preview-trim.png') });
    t = Date.now();
    await ctx.editors.trim(rec.id, { start: 0.5, end: 2.0 });
    const trimmed = ctx.shelf.find(rec.id);
    log('trim', { ms: Date.now() - t, path: trimmed.path, isTrimmed: trimmed.isTrimmed, duration: trimmed.duration, probe: probe(trimmed.path) });
    await wait(1500);
    log('preview-after-trim', { size: await snap(editorWin(), 'preview-after-trim.png') });

    // Pipeline (expects whatever the endpoint gives back, including offline errors).
    if (process.env.FRAME_SELFTEST_ENDPOINT) {
      await ctx.shelf.pipe(rec.id, 'Frame for Windows self-test');
      log('pipe', { state: ctx.shelf.pipelineState(ctx.shelf.find(rec.id)) });
      await wait(400);
      log('shelf-after-pipe', { size: await snap(shelfWin(), 'shelf-after-pipe.png') });
    }
    editorWin().destroy();

    // Selection overlay (dims every display, so only in interactive runs).
    if (interactive) {
    const pending = ctx.selection.select('screenshot');
    await wait(1000);
    const overlay = [...ctx.selection.pool.values()].find((e) => e.display.id === display.id);
    log('selection', { visible: overlay.win.isVisible(), size: await snap(overlay.win, 'selection.png') });
    ctx.selection.cancel();
    log('selection-cancelled', { region: await pending });
    }

    // Share sheet: opened from the running app, then closed again.
    if (interactive && process.env.FRAME_SELFTEST_SHARE) {
      ctx.shelf.share(id1, null);
      await wait(3500);
      await desktop('desktop-share.png');
      try { execFileSync('taskkill.exe', ['/IM', 'FrameShare.exe', '/F']); } catch { /* already closed */ }
      log('share', {});
    }
    log('done', { ok: true });
  } catch (error) {
    log('error', { message: error.stack || String(error) });
  } finally {
    if (pattern && !pattern.isDestroyed()) pattern.destroy();
    setTimeout(() => ctx.quit(), 500);
  }
}

module.exports = { run };
