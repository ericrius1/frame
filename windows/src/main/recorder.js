'use strict';
// Screen recording, two ways:
//  * GPU (preferred, one display): ffmpeg's ddagrab hands Desktop Duplication frames of
//    the selected area straight to NVENC, so recording holds 60 fps even when the PC is
//    busy. Audio, if any, comes from the hidden renderer below and is muxed in after.
//  * Chromium (fallback): a hidden renderer captures the display, crops on the GPU, mixes
//    audio and encodes H.264/AAC with MediaRecorder.
// Both write a fragmented MP4 while recording and finish with a fast-start MP4.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { BrowserWindow, ipcMain, nativeImage, screen } = require('electron');
const { physicalCrop, recordingPixelSize } = require('./geometry');
const { newCaptureName } = require('./captureFiles');
const { screenSource, physicalSize, writeThumbnail } = require('./capture');
const ffmpeg = require('./ffmpeg');

const UI = path.join(__dirname, '..', 'ui');
const PRELOAD = path.join(__dirname, '..', 'preload.js');

function bitrateFor(size, fps) {
  return Math.round(Math.min(50e6, Math.max(6e6, size.width * size.height * fps * 0.1)));
}

class Recorder extends EventEmitter {
  constructor({ capturesDir, thumbsDir }) {
    super();
    this.capturesDir = capturesDir;
    this.thumbsDir = thumbsDir;
    this.win = null;
    this.session = null;

    ipcMain.on('frame:recorder-chunk', (event, data) => {
      const session = this.session;
      if (!session || event.sender !== this.win?.webContents || session.fd == null) return;
      try {
        fs.writeSync(session.fd, Buffer.from(data));
        session.bytes += data.byteLength;
      } catch (error) {
        this.fail(session, error);
      }
    });
    ipcMain.on('frame:recorder-started', (event, info) => {
      const session = this.session;
      if (session && event.sender === this.win?.webContents && session.startWaiter) {
        if (session.mode !== 'gpu') session.phase = 'recording';
        session.startWaiter.resolve(info || {});
      }
    });
    ipcMain.on('frame:recorder-stopped', (event, info) => {
      const session = this.session;
      if (session && event.sender === this.win?.webContents && session.stopWaiter) session.stopWaiter.resolve(info || {});
    });
    ipcMain.on('frame:recorder-error', (event, message) => {
      const session = this.session;
      if (session && event.sender === this.win?.webContents) this.fail(session, new Error(message || 'Screen recording stopped unexpectedly.'));
    });
  }

  get isActive() { return Boolean(this.session); }

  ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.ready;
    this.win = new BrowserWindow({
      show: false,
      width: 320,
      height: 200,
      skipTaskbar: true,
      title: 'Frame recorder',
      webPreferences: { preload: PRELOAD, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' }
    });
    this.win.on('closed', () => {
      this.win = null;
      if (this.session) this.fail(this.session, new Error('The recorder closed unexpectedly.'));
    });
    this.ready = this.win.loadFile(path.join(UI, 'recorder.html'));
    return this.ready;
  }

  /** GPU capture needs ffmpeg with ddagrab + NVENC, and one display (ddagrab numbers outputs its own way). */
  async canUseGPU() {
    if (process.env.FRAME_RECORDER === 'chromium') return false;
    if (screen.getAllDisplays().length !== 1) return false;
    return ffmpeg.gpuCaptureAvailable();
  }

  async start(region, audioMode) {
    if (this.session) throw new Error('A recording is already in progress.');
    if (await this.canUseGPU()) {
      try {
        await this.startGPU(region, audioMode);
        return;
      } catch (error) {
        if (!error.useFallback) throw error;
        this.lastGPUError = error.message;
      }
    }
    await this.startChromium(region, audioMode);
  }

  async startGPU(region, audioMode) {
    const { display, rect } = region;
    const phys = physicalSize(display);
    const crop = physicalCrop(rect, display.bounds, phys);
    const out = recordingPixelSize(crop);
    const fps = 60;
    const wantsAudio = audioMode && audioMode !== 'none';
    fs.mkdirSync(this.capturesDir, { recursive: true });
    const id = crypto.randomUUID();
    const finalPath = path.join(this.capturesDir, newCaptureName('recording'));
    const videoPath = path.join(this.capturesDir, `.Frame-recording-${id}.video.mp4`);
    const audioRaw = path.join(this.capturesDir, `.Frame-recording-${id}.audio.part`);
    const session = {
      mode: 'gpu', phase: 'starting', finalPath, rawPath: videoPath, audioPath: wantsAudio ? audioRaw : null,
      fd: wantsAudio ? fs.openSync(audioRaw, 'w') : null, bytes: 0, out, audioStartedAt: null,
      capture: null, error: null, startWaiter: null, stopWaiter: null
    };
    this.session = session;
    const fallback = (error) => Object.assign(error, { useFallback: true });
    try {
      // Audio first: it starts in a few ms, and the lead-in is trimmed when muxing.
      if (wantsAudio) {
        await this.ensureWindow();
        const source = await screenSource(display, { width: 0, height: 0 });
        const info = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Audio recording did not start. Please try again.')), 15000);
          session.startWaiter = {
            resolve: (value) => { clearTimeout(timer); session.startWaiter = null; resolve(value); },
            reject: (error) => { clearTimeout(timer); session.startWaiter = null; reject(error); }
          };
          this.win.webContents.send('frame:recorder-start', {
            audioOnly: true,
            sourceId: source.id,
            audio: {
              system: audioMode === 'system' || audioMode === 'both',
              microphone: audioMode === 'microphone' || audioMode === 'both'
            }
          });
        });
        session.audioStartedAt = info.startedAt || Date.now();
        session.audioMime = info.mimeType || '';
      }

      const capture = ffmpeg.startGPUCapture({ crop, out, fps, bitrate: bitrateFor(out, fps), file: videoPath });
      session.capture = capture;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { capture.kill(); reject(fallback(new Error('GPU capture did not start.'))); }, 10000);
        capture.onFirstFrame = () => { clearTimeout(timer); capture.onExit = null; resolve(); };
        capture.onExit = () => { clearTimeout(timer); reject(fallback(new Error(capture.errorText()))); };
      });
      session.phase = 'recording';
      capture.onExit = (code) => {
        if (session.phase === 'recording') this.fail(session, new Error(`Screen recording stopped unexpectedly. ${capture.errorText()}`));
      };
    } catch (error) {
      if (session.capture) session.capture.kill();
      this.cleanup(session, { keepRaw: false });
      if (session.audioPath) fs.rmSync(session.audioPath, { force: true });
      if (wantsAudio && this.win && !this.win.isDestroyed()) this.win.webContents.send('frame:recorder-abort');
      throw error;
    }
  }

  async stopGPU(session) {
    session.phase = 'stopping';
    const capture = session.capture;
    const code = await capture.stop();
    let info = {};
    if (session.audioPath) {
      try {
        info = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('The audio did not finish saving.')), 20000);
          session.stopWaiter = {
            resolve: (value) => { clearTimeout(timer); session.stopWaiter = null; resolve(value); },
            reject: (error) => { clearTimeout(timer); session.stopWaiter = null; reject(error); }
          };
          this.win.webContents.send('frame:recorder-stop');
        });
      } catch (error) {
        info = { audioError: error.message };
      }
    }
    this.cleanup(session, { keepRaw: true });
    if (!fs.existsSync(session.rawPath) || fs.statSync(session.rawPath).size === 0) {
      throw new Error(`The recording did not contain any video. ${code ? capture.errorText() : ''}`.trim());
    }
    const durationGuess = capture.firstFrameAt ? (Date.now() - capture.firstFrameAt) / 1000 : 0;
    let audioNote = null;
    if (session.audioPath && session.bytes > 0 && !info.audioError) {
      const offset = (session.audioStartedAt - capture.firstFrameAt) / 1000;
      try {
        await ffmpeg.muxAudio(session.rawPath, session.audioPath, offset, session.finalPath);
        fs.rmSync(session.rawPath, { force: true });
      } catch (error) {
        audioNote = error.message;
      }
    } else if (session.audioPath) {
      audioNote = info.audioError || 'No audio was captured.';
    }
    if (!fs.existsSync(session.finalPath)) await ffmpeg.finalizeRecording(session.rawPath, session.finalPath);
    if (session.audioPath) fs.rmSync(session.audioPath, { force: true });
    const duration = (await ffmpeg.probeDuration(session.finalPath)) || durationGuess || null;
    fs.mkdirSync(this.thumbsDir, { recursive: true });
    const thumbnail = await ffmpeg.firstFramePNG(session.finalPath, path.join(this.thumbsDir, `${crypto.randomUUID()}.png`));
    this.lastStats = {
      mode: 'gpu', frames: capture.frames, fps: duration ? capture.frames / duration : 0,
      audioOffset: session.audioPath ? (session.audioStartedAt - capture.firstFrameAt) / 1000 : null,
      firstFrameAt: capture.firstFrameAt,
      audioMime: session.audioMime || null, audioNote
    };
    return { kind: 'recording', path: session.finalPath, thumbnail, pixelSize: session.out, duration, audioNote };
  }

  async startChromium(region, audioMode) {
    const { display, rect } = region;
    const phys = physicalSize(display);
    const crop = physicalCrop(rect, display.bounds, phys);
    const out = recordingPixelSize(crop);
    const fps = 60;
    await this.ensureWindow();
    const source = await screenSource(display, { width: 0, height: 0 });
    fs.mkdirSync(this.capturesDir, { recursive: true });
    const finalPath = path.join(this.capturesDir, newCaptureName('recording'));
    const rawPath = path.join(this.capturesDir, `.Frame-recording-${crypto.randomUUID()}.part.mp4`);
    const session = {
      phase: 'starting', finalPath, rawPath, fd: fs.openSync(rawPath, 'w'), bytes: 0, out,
      startedAt: null, error: null, startWaiter: null, stopWaiter: null
    };
    this.session = session;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Screen recording did not start. Please try again.')), 15000);
        session.startWaiter = {
          resolve: () => { clearTimeout(timer); session.startWaiter = null; resolve(); },
          reject: (error) => { clearTimeout(timer); session.startWaiter = null; reject(error); }
        };
        this.win.webContents.send('frame:recorder-start', {
          sourceId: source.id,
          phys,
          crop,
          out,
          fps,
          videoBitsPerSecond: bitrateFor(out, fps),
          audio: {
            system: audioMode === 'system' || audioMode === 'both',
            microphone: audioMode === 'microphone' || audioMode === 'both'
          }
        });
      });
      session.startedAt = Date.now();
    } catch (error) {
      this.cleanup(session, { keepRaw: false });
      if (this.win && !this.win.isDestroyed()) this.win.webContents.send('frame:recorder-abort');
      throw error;
    }
  }

  async stop() {
    const session = this.session;
    if (!session || session.phase !== 'recording') throw new Error('There is no active recording to stop.');
    if (session.mode === 'gpu') {
      try {
        return await this.stopGPU(session);
      } catch (error) {
        this.cleanup(session, { keepRaw: true });
        throw recoveryError(error, session.rawPath);
      }
    }
    session.phase = 'stopping';
    let info;
    try {
      info = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The recording did not finish saving. Please try a new recording.')), 20000);
        session.stopWaiter = {
          resolve: (value) => { clearTimeout(timer); session.stopWaiter = null; resolve(value); },
          reject: (error) => { clearTimeout(timer); session.stopWaiter = null; reject(error); }
        };
        this.win.webContents.send('frame:recorder-stop');
      });
    } catch (error) {
      this.cleanup(session, { keepRaw: true });
      throw recoveryError(error, session.rawPath);
    }
    this.cleanup(session, { keepRaw: true });
    this.lastStats = info.stats || null;
    if (session.bytes <= 0) {
      fs.rmSync(session.rawPath, { force: true });
      throw new Error('The recording did not contain any video. Please try again.');
    }
    await ffmpeg.finalizeRecording(session.rawPath, session.finalPath);
    const probed = await ffmpeg.probeDuration(session.finalPath);
    const duration = probed || (info.durationMs > 0 ? info.durationMs / 1000 : null);
    let thumbnail = null;
    if (info.thumbnail) {
      const image = nativeImage.createFromDataURL(info.thumbnail);
      if (!image.isEmpty()) thumbnail = writeThumbnail(image, this.thumbsDir);
    }
    if (!thumbnail) {
      fs.mkdirSync(this.thumbsDir, { recursive: true });
      thumbnail = await ffmpeg.firstFramePNG(session.finalPath, path.join(this.thumbsDir, `${crypto.randomUUID()}.png`));
    }
    return { kind: 'recording', path: session.finalPath, thumbnail, pixelSize: session.out, duration };
  }

  cleanup(session, { keepRaw }) {
    if (session.fd != null) {
      try { fs.closeSync(session.fd); } catch { /* already closed */ }
      session.fd = null;
    }
    if (!keepRaw) fs.rmSync(session.rawPath, { force: true });
    if (this.session === session) this.session = null;
  }

  fail(session, error) {
    if (session.error) return;
    session.error = error;
    if (session.startWaiter) { session.startWaiter.reject(error); return; }
    if (session.stopWaiter) { session.stopWaiter.reject(error); return; }
    if (session.phase === 'recording') {
      session.phase = 'failed';
      if (session.capture) session.capture.kill();
      this.cleanup(session, { keepRaw: true });
      if (session.audioPath) fs.rmSync(session.audioPath, { force: true });
      if (this.win && !this.win.isDestroyed()) this.win.webContents.send('frame:recorder-abort');
      this.emit('failed', recoveryError(error, session.rawPath));
    }
  }
}

function recoveryError(error, file) {
  const exists = (() => { try { return fs.statSync(file).size > 0; } catch { return false; } })();
  if (!exists) return error;
  return new Error(`${error.message}\n\nA recovery file may be available at:\n${file}`);
}

module.exports = { Recorder, bitrateFor };
