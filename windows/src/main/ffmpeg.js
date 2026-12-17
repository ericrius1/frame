'use strict';
// ffmpeg finishes recordings (fragmented MP4 -> fast-start MP4) and trims clips.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let cached;

function candidates() {
  const list = [];
  if (process.env.FRAME_FFMPEG) list.push(process.env.FRAME_FFMPEG);
  try {
    const found = execFileSync('where.exe', ['ffmpeg'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    list.push(...found);
  } catch {
    // Not on PATH.
  }
  const local = process.env.LOCALAPPDATA || '';
  list.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
  list.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  return list;
}

function ffmpegPath() {
  if (cached !== undefined) return cached;
  cached = candidates().find((file) => { try { return fs.statSync(file).isFile(); } catch { return false; } }) || null;
  return cached;
}

function ffprobePath() {
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) return null;
  const probe = path.join(path.dirname(ffmpeg), 'ffprobe.exe');
  return fs.existsSync(probe) ? probe : null;
}

function run(binary, args, { onProgress, totalSeconds } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true });
    let stderr = '';
    let stdoutBuffer = '';
    child.stdout.on('data', (data) => {
      if (!onProgress || !totalSeconds) return;
      stdoutBuffer += data.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop();
      for (const line of lines) {
        const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (match) onProgress(Math.min(1, Math.max(0, Number(match[1]) / 1e6 / totalSeconds)));
      }
    });
    child.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ')}`));
    });
  });
}

async function probeDuration(file) {
  const probe = ffprobePath();
  if (!probe) return null;
  return new Promise((resolve) => {
    const child = spawn(probe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const value = parseFloat(out.trim());
      resolve(Number.isFinite(value) && value > 0 ? value : null);
    });
  });
}

/** Rewrite the recorder's fragmented MP4 as a regular fast-start MP4 without re-encoding. */
async function finalizeRecording(raw, destination) {
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) {
    await fs.promises.rename(raw, destination);
    return { remuxed: false };
  }
  const staged = `${destination}.partial.mp4`;
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw, '-map', '0', '-c', 'copy', '-movflags', '+faststart', staged]);
    await fs.promises.rename(staged, destination);
    await fs.promises.rm(raw, { force: true });
    return { remuxed: true };
  } catch (error) {
    await fs.promises.rm(staged, { force: true });
    // Keep the capture: the fragmented MP4 still plays everywhere that matters.
    await fs.promises.rename(raw, destination);
    return { remuxed: false, error };
  }
}

/** Frame-accurate trim, re-encoded on the GPU (NVENC) with a software fallback. */
async function trim(source, destination, start, end, onProgress) {
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) throw new Error('Trimming needs ffmpeg. Install it (winget install ffmpeg) and try again.');
  const duration = Math.max(0.1, end - start);
  const staged = `${destination}.partial.mp4`;
  const common = ['-hide_banner', '-loglevel', 'error', '-y', '-ss', start.toFixed(3), '-i', source,
    '-t', duration.toFixed(3), '-map', '0:v:0', '-map', '0:a?', '-progress', 'pipe:1', '-nostats'];
  const audio = ['-c:a', 'aac', '-b:a', '192k'];
  const tail = ['-pix_fmt', 'yuv420p', '-movflags', '+faststart', staged];
  const encoders = [
    ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '18', '-b:v', '0', '-profile:v', 'high'],
    ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-profile:v', 'high']
  ];
  let lastError;
  for (const video of encoders) {
    try {
      await run(ffmpeg, [...common, ...video, ...audio, ...tail], { onProgress, totalSeconds: duration });
      await fs.promises.rename(staged, destination);
      return;
    } catch (error) {
      lastError = error;
      await fs.promises.rm(staged, { force: true });
    }
  }
  throw new Error(`The trimmed video couldn’t be exported. ${lastError ? lastError.message : ''}`.trim());
}

/** PNG of the first frame, for capture cards. */
async function firstFramePNG(source, destination, maxWidth = 960) {
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) return null;
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-frames:v', '1',
      '-vf', `scale='min(${maxWidth},iw)':-2`, destination]);
    return destination;
  } catch {
    return null;
  }
}

let gpuCapture;

/** True when this ffmpeg can grab the desktop on the GPU (ddagrab) and encode with NVENC. */
function gpuCaptureAvailable() {
  if (gpuCapture) return gpuCapture;
  gpuCapture = new Promise((resolve) => {
    const ffmpeg = ffmpegPath();
    if (!ffmpeg) { resolve(false); return; }
    const list = (args) => new Promise((done) => {
      const child = spawn(ffmpeg, ['-hide_banner', ...args], { windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', () => done(''));
      child.on('close', () => done(out));
    });
    Promise.all([list(['-filters']), list(['-encoders'])]).then(([filters, encoders]) => {
      resolve(/\bddagrab\b/.test(filters) && /\bh264_nvenc\b/.test(encoders));
    });
  });
  return gpuCapture;
}

/**
 * Record an area of one display entirely on the GPU: Desktop Duplication frames go
 * straight to NVENC as D3D11 textures. Writes a fragmented MP4 so nothing is lost if
 * the process dies. `crop` is in physical pixels relative to the display.
 */
function startGPUCapture({ output = 0, crop, out, fps = 60, bitrate, file }) {
  const ffmpeg = ffmpegPath();
  const scale = crop.width !== out.width || crop.height !== out.height;
  // Without scaling, capture exactly the even-sized output area.
  const grab = scale ? crop : { ...crop, width: out.width, height: out.height };
  // showinfo sits in the capture graph itself, so it logs each frame the moment ddagrab
  // hands it over; that arrival time is our clock for lining up the separately recorded
  // audio (ffmpeg's -progress output lags by ~0.25 s).
  const source = `ddagrab=output_idx=${output}:framerate=${fps}:video_size=${grab.width}x${grab.height}` +
    `:offset_x=${grab.x}:offset_y=${grab.y}:draw_mouse=1,showinfo` +
    (scale ? `,scale_d3d11=${out.width}:${out.height}` : '');
  const args = [
    '-hide_banner', '-loglevel', 'info', '-nostats',
    '-f', 'lavfi', '-i', source,
    // -delay 0: no frames held back inside NVENC.
    '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-delay', '0', '-rc', 'vbr', '-cq', '19', '-b:v', '0',
    '-maxrate', String(bitrate), '-bufsize', String(bitrate * 2), '-profile:v', 'high', '-g', String(fps * 2),
    '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-y', file
  ];
  const child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const capture = {
    child, frames: 0, firstFrameAt: null, firstPts: null, stderr: '', exited: false, exitCode: null,
    onFirstFrame: null, onExit: null
  };
  let buffer = '';
  child.stderr.on('data', (data) => {
    const now = Date.now();
    buffer += data.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const match = /Parsed_showinfo.*\bn:\s*(\d+).*\bpts_time:(-?[\d.]+)/.exec(line);
      if (!match) {
        if (!/Parsed_showinfo/.test(line)) capture.stderr = (capture.stderr + line + '\n').slice(-4000);
        continue;
      }
      const pts = Number(match[2]);
      capture.frames = Number(match[1]) + 1;
      if (capture.firstPts == null) capture.firstPts = pts;
      // Frame timestamps follow the wall clock; the earliest arrival has the least delay.
      const estimate = now - (pts - capture.firstPts) * 1000;
      capture.firstFrameAt = capture.firstFrameAt == null ? estimate : Math.min(capture.firstFrameAt, estimate);
      if (capture.onFirstFrame) { const cb = capture.onFirstFrame; capture.onFirstFrame = null; cb(); }
    }
  });
  const finish = (code) => {
    if (capture.exited) return;
    capture.exited = true;
    capture.exitCode = code;
    if (capture.onExit) capture.onExit(code);
  };
  child.on('error', (error) => { capture.stderr += error.message; finish(-1); });
  child.on('close', finish);
  capture.errorText = () => capture.stderr.split(/\r?\n/).filter((l) => /error|fail|invalid|cannot|could not/i.test(l)).slice(-3).join(' ')
    || `ffmpeg exited with code ${capture.exitCode}`;
  capture.stop = (timeoutMs = 15000) => new Promise((resolve) => {
    if (capture.exited) { resolve(capture.exitCode); return; }
    capture.onExit = (code) => resolve(code);
    try { child.stdin.write('q'); child.stdin.end(); } catch { /* already closing */ }
    setTimeout(() => { if (!capture.exited) child.kill(); }, timeoutMs);
  });
  capture.kill = () => { if (!capture.exited) child.kill(); };
  return capture;
}

/**
 * Put separately captured audio under a GPU recording. `audioOffset` is how many
 * seconds after the first video frame the audio began (negative: before it).
 */
async function muxAudio(videoFile, audioFile, audioOffset, destination) {
  const ffmpeg = ffmpegPath();
  const staged = `${destination}.partial.mp4`;
  const audioInput = audioOffset >= 0
    ? ['-itsoffset', audioOffset.toFixed(3), '-i', audioFile]
    : ['-ss', (-audioOffset).toFixed(3), '-i', audioFile];
  try {
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoFile, ...audioInput,
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
      '-movflags', '+faststart', staged]);
    await fs.promises.rename(staged, destination);
  } catch (error) {
    await fs.promises.rm(staged, { force: true });
    throw error;
  }
}

module.exports = {
  ffmpegPath, ffprobePath, probeDuration, finalizeRecording, trim, firstFramePNG,
  gpuCaptureAvailable, startGPUCapture, muxAudio
};
