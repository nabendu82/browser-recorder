// Shared recording helpers used by offscreen.js (tab mode), recorder.js (screen/window mode)
// and popup.js (encoder warm-up).

// Prefer MP4 so the file opens in QuickTime on macOS; fall back to WebM on older Chrome.
const MIME_TYPES = [
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

function pickMimeType() {
  return MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

// Same naming style as macOS screenshots: "Recording 2026-10-06 at 18.20.11.mp4"
function makeFilename(mimeType) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ext = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
  return `Recording ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} at ` +
    `${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}.${ext}`;
}

// Mixes every audio track from `sources` into one track. Optionally plays
// `monitor` stream back to the speakers (tab capture mutes the tab otherwise).
function mixAudio(sources, monitor) {
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  for (const stream of sources) {
    if (!stream.getAudioTracks().length) continue;
    const node = ctx.createMediaStreamSource(stream);
    node.connect(dest);
    if (stream === monitor) node.connect(ctx.destination);
  }
  ctx.resume();
  return { ctx, tracks: dest.stream.getAudioTracks() };
}

// The first time Chrome uses its H.264 (MP4) encoder after launch, the encoder takes
// about 3 s to start. MediaRecorder keeps the first ~10 frames and drops the rest
// until the encoder is ready, so the recording opened on a frozen picture. Encoding
// one throwaway frame first pays that cost before the real recording begins.
// The encoder stays ready for the whole browser session, so warming up in the popup
// also helps the recording page. Usually takes 0.3–1.6 s.
const WARM_UP_LIMIT_MS = 3000; // never hold a recording back longer than the freeze it prevents
let warmUpPromise = null;

function warmUpEncoder() {
  if (!warmUpPromise) {
    const t0 = performance.now();
    const limit = new Promise((r) => setTimeout(r, WARM_UP_LIMIT_MS, 'timed out'));
    warmUpPromise = Promise.race([warmUp().then(() => 'ready'), limit])
      .catch((err) => `failed: ${err.message || err}`)
      .then((result) => console.info(`[Browser Recorder] encoder warm-up ${result} in ${Math.round(performance.now() - t0)} ms`));
  }
  return warmUpPromise;
}

async function warmUp() {
  if (!pickMimeType().startsWith('video/mp4') || typeof VideoEncoder === 'undefined') return;
  const config = {
    codec: 'avc1.640028', // H.264 High, level 4.0 (1080p)
    width: 1920,
    height: 1080,
    bitrate: 8_000_000,
    framerate: 60,
    hardwareAcceleration: 'prefer-hardware',
  };
  if (!(await VideoEncoder.isConfigSupported(config)).supported) return;
  const encoder = new VideoEncoder({ output: () => {}, error: () => {} });
  try {
    encoder.configure(config);
    const canvas = new OffscreenCanvas(config.width, config.height);
    canvas.getContext('2d').fillRect(0, 0, config.width, config.height);
    const frame = new VideoFrame(canvas, { timestamp: 0 });
    encoder.encode(frame, { keyFrame: true });
    frame.close();
    await encoder.flush();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

function startRecorder(stream, onDone) {
  const mimeType = pickMimeType();
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: 8_000_000,
    audioBitsPerSecond: 192_000,
  });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => {
    const blob = new Blob(chunks, { type: recorder.mimeType });
    onDone(blob, makeFilename(recorder.mimeType));
  };
  recorder.start(1000);
  return recorder;
}
