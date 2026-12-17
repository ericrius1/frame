'use strict';
// Hidden recorder: display capture -> GPU crop -> MediaRecorder (H.264 + AAC MP4).
// VideoFrames flow through MediaStreamTrackProcessor/Generator, so nothing depends on
// this window being painted.

let session = null;

const MIME_CANDIDATES = (withAudio) => withAudio
  ? ['video/mp4;codecs=avc1.640034,mp4a.40.2', 'video/mp4;codecs=avc1.64002A,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
  : ['video/mp4;codecs=avc1.640034', 'video/mp4;codecs=avc1.64002A', 'video/mp4;codecs=avc1', 'video/mp4'];

function pickMime(withAudio) {
  return MIME_CANDIDATES(withAudio).find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

async function captureStreams(config) {
  // Audio-only sessions (GPU recordings) still need a desktop video track for loopback
  // audio, so they ask for a tiny, 1 fps one.
  const video = config.audioOnly
    ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: config.sourceId, maxWidth: 320, maxHeight: 180, maxFrameRate: 1 } }
    : {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: config.sourceId,
        minWidth: config.phys.width,
        maxWidth: config.phys.width,
        minHeight: config.phys.height,
        maxHeight: config.phys.height,
        maxFrameRate: config.fps
      }
    };
  const audio = config.audio.system ? { mandatory: { chromeMediaSource: 'desktop' } } : false;
  const display = config.audioOnly && !config.audio.system
    ? new MediaStream()
    : await navigator.mediaDevices.getUserMedia({ audio, video });
  let microphone = null;
  if (config.audio.microphone) {
    try {
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
        video: false
      });
    } catch (error) {
      display.getTracks().forEach((t) => t.stop());
      throw new Error(`Microphone access is needed. Allow it in Windows Settings → Privacy & security → Microphone, or choose None or System audio. (${error.message})`);
    }
  }
  return { display, microphone };
}

function mixAudio(tracks) {
  if (!tracks.length) return { track: null, context: null };
  const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  const destination = context.createMediaStreamDestination();
  destination.channelCount = 2;
  for (const track of tracks) {
    context.createMediaStreamSource(new MediaStream([track])).connect(destination);
  }
  context.resume().catch(() => {});
  return { track: destination.stream.getAudioTracks()[0], context };
}

async function makeThumbnail(canvas) {
  const maxDimension = 960;
  const scale = Math.min(1, maxDimension / Math.max(canvas.width, canvas.height));
  const thumb = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  const ctx = thumb.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  const blob = await thumb.convertToBlob({ type: 'image/png' });
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

async function start(config) {
  if (session) stopTracks(session);
  const current = {
    config, tracks: [], context: null, recorder: null, queue: Promise.resolve(), thumbnail: null,
    firstTs: null, lastTs: null, stopped: false, stats: { frames: 0, drawMs: 0, maxDrawMs: 0, settings: null }
  };
  session = current;
  try {
    const { display, microphone } = await captureStreams(config);
    current.tracks.push(...display.getTracks(), ...(microphone ? microphone.getTracks() : []));
    if (session !== current) { stopTracks(current); return; }

    if (config.audioOnly) {
      await startAudioOnly(current, display, microphone);
      return;
    }

    const [videoTrack] = display.getVideoTracks();
    current.stats.settings = videoTrack.getSettings();
    const audioTracks = [...display.getAudioTracks(), ...(microphone ? microphone.getAudioTracks() : [])];
    const mixed = mixAudio(audioTracks);
    current.context = mixed.context;

    const { crop, out, phys } = config;
    const canvas = new OffscreenCanvas(out.width, out.height);
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    ctx.imageSmoothingQuality = 'high';
    const processor = new MediaStreamTrackProcessor({ track: videoTrack });
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const transform = new TransformStream({
      transform(frame, controller) {
        const t0 = performance.now();
        const kx = frame.displayWidth / phys.width;
        const ky = frame.displayHeight / phys.height;
        ctx.drawImage(frame, crop.x * kx, crop.y * ky, crop.width * kx, crop.height * ky, 0, 0, out.width, out.height);
        const timestamp = frame.timestamp;
        frame.close();
        if (current.firstTs == null) {
          current.firstTs = timestamp;
          current.thumbnail = makeThumbnail(canvas);
        }
        current.lastTs = timestamp;
        controller.enqueue(new VideoFrame(canvas, { timestamp }));
        const spent = performance.now() - t0;
        current.stats.frames += 1;
        current.stats.drawMs += spent;
        current.stats.maxDrawMs = Math.max(current.stats.maxDrawMs, spent);
      }
    });
    processor.readable.pipeThrough(transform).pipeTo(generator.writable).catch(() => {});
    current.tracks.push(generator);

    const outputTracks = [generator, ...(mixed.track ? [mixed.track] : [])];
    const mimeType = pickMime(Boolean(mixed.track));
    if (!mimeType) throw new Error('This version of Windows cannot record H.264 MP4 video.');
    const recorder = new MediaRecorder(new MediaStream(outputTracks), {
      mimeType,
      videoBitsPerSecond: config.videoBitsPerSecond,
      audioBitsPerSecond: 192000,
      videoKeyFrameIntervalDuration: 2000
    });
    current.recorder = recorder;
    current.mimeType = mimeType;
    recorder.ondataavailable = (event) => {
      if (!event.data || !event.data.size) return;
      const blob = event.data;
      current.queue = current.queue.then(async () => {
        window.frame.send('frame:recorder-chunk', await blob.arrayBuffer());
      });
    };
    recorder.onerror = (event) => {
      if (current.stopped) return;
      window.frame.send('frame:recorder-error', (event.error && event.error.message) || 'The recorder failed.');
    };
    recorder.onstart = () => window.frame.send('frame:recorder-started');
    videoTrack.addEventListener('ended', () => {
      if (!current.stopped) window.frame.send('frame:recorder-error', 'Screen capture was stopped by Windows.');
    });
    recorder.start(1000);
  } catch (error) {
    stopTracks(current);
    if (session === current) session = null;
    window.frame.send('frame:recorder-error', error.message || String(error));
  }
}

const AUDIO_MIME = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/webm'];

/** Sound for a GPU recording: ffmpeg records the picture, this records the audio. */
async function startAudioOnly(current, display, microphone) {
  const audioTracks = [...display.getAudioTracks(), ...(microphone ? microphone.getAudioTracks() : [])];
  const mixed = mixAudio(audioTracks);
  current.context = mixed.context;
  if (!mixed.track) throw new Error('No audio source was available.');
  const mimeType = AUDIO_MIME.find((type) => MediaRecorder.isTypeSupported(type)) || '';
  const recorder = new MediaRecorder(new MediaStream([mixed.track]), { mimeType, audioBitsPerSecond: 192000 });
  current.recorder = recorder;
  current.mimeType = recorder.mimeType || mimeType;
  recorder.ondataavailable = (event) => {
    if (!event.data || !event.data.size) return;
    const blob = event.data;
    current.queue = current.queue.then(async () => {
      window.frame.send('frame:recorder-chunk', await blob.arrayBuffer());
    });
  };
  recorder.onerror = (event) => {
    if (current.stopped) return;
    window.frame.send('frame:recorder-error', (event.error && event.error.message) || 'The audio recorder failed.');
  };
  // The first recorded sample left the sound card one processing block before onstart.
  recorder.onstart = () => window.frame.send('frame:recorder-started', {
    startedAt: Date.now() - (mixed.context.baseLatency || 0) * 1000,
    mimeType: current.mimeType
  });
  recorder.start(1000);
}

function stopTracks(current) {
  current.stopped = true;
  for (const track of current.tracks) {
    try { track.stop(); } catch { /* ignore */ }
  }
  if (current.context) current.context.close().catch(() => {});
}

async function stop() {
  const current = session;
  if (!current || !current.recorder) {
    window.frame.send('frame:recorder-error', 'There is no active recording to stop.');
    return;
  }
  current.stopped = true;
  const finished = new Promise((resolve) => { current.recorder.onstop = resolve; });
  if (current.recorder.state !== 'inactive') current.recorder.stop();
  await finished;
  await current.queue;
  stopTracks(current);
  const thumbnail = current.thumbnail ? await current.thumbnail : null;
  const durationMs = current.firstTs != null && current.lastTs != null ? (current.lastTs - current.firstTs) / 1000 : 0;
  if (session === current) session = null;
  const { stats } = current;
  stats.avgDrawMs = stats.frames ? stats.drawMs / stats.frames : 0;
  stats.fps = durationMs > 0 ? (stats.frames - 1) / (durationMs / 1000) : 0;
  window.frame.send('frame:recorder-stopped', { mimeType: current.mimeType, thumbnail, durationMs, stats });
}

function abort() {
  const current = session;
  if (!current) return;
  session = null;
  current.stopped = true;
  try { if (current.recorder && current.recorder.state !== 'inactive') current.recorder.stop(); } catch { /* ignore */ }
  stopTracks(current);
}

window.frame.on('frame:recorder-start', (config) => { start(config); });
window.frame.on('frame:recorder-stop', () => { stop(); });
window.frame.on('frame:recorder-abort', () => abort());
