// disc-worker.js - analyses the camera frames off the main thread (Phase 5b).
//
// Pose tracking keeps the main thread ~90% busy (about 80 ms a frame), which left the disc tracker
// about 6 frames a second: too few to follow a putt. Here the camera's frames arrive through a
// MediaStreamTrackProcessor stream, the corridor is cut out, and the blob extraction from outcome.js
// runs at the camera's own rate. Results go back to the page as small frame records.
//
// Messages in:  { type: 'init', readable, timeOrigin, roi, player } | { type: 'roi', roi } |
//               { type: 'player', player } | { type: 'reset' } | { type: 'stop' }
// Messages out: { type: 'frame', f } | { type: 'info', info } | { type: 'error', message }

import { CONFIG } from './config.js';
import { analysisSize, createFrameAnalyzer, analyzeCapturedFrames, selectCaptureStills } from './outcome.js';

const C = CONFIG.OUTCOME;
const analyzer = createFrameAnalyzer(C);
let roi = null;
let player = null;
let stopped = false;
let originShift = 0; // worker clock -> page clock (both are performance.now() based)
let canvas = null;
let g = null;
let capture = null;
let retainedCaptures = []; // bounded to the last three complete frame bursts

function rgbHalf(px, w, h) {
  const cw = Math.max(1, Math.floor(w / 2));
  const ch = Math.max(1, Math.floor(h / 2));
  const rgb = new Uint8Array(cw * ch * 3);
  for (let y = 0, o = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1, o += 3) {
      const i = ((y * 2) * w + x * 2) * 4;
      rgb[o] = px[i]; rgb[o + 1] = px[i + 1]; rgb[o + 2] = px[i + 2];
    }
  }
  return rgb;
}

let n = 0; let fpsT = 0; let fps = 0; let msAvg = 0; let lastW = 0; let lastH = 0;

function handle(frame) {
  const t0 = performance.now();
  const frameT = t0 + originShift;
  const capturing = !!capture && frameT >= capture.startT && frameT <= capture.endT;
  const frameRoi = capturing || (capture && frameT > capture.endT) ? capture.roi : roi;
  if (!frameRoi) return;
  const vw = frame.displayWidth;
  const vh = frame.displayHeight;
  const z = analysisSize(vw, vh, frameRoi, C);
  if (!canvas || canvas.width !== z.w || canvas.height !== z.h) {
    canvas = new OffscreenCanvas(z.w, z.h);
    g = canvas.getContext('2d', { willReadFrequently: true });
  }
  g.drawImage(frame, z.sx, z.sy, z.sw, z.sh, 0, 0, z.w, z.h);
  const px = g.getImageData(0, 0, z.w, z.h).data;
  if (capturing) {
    const luma = new Uint8Array(z.w * z.h);
    for (let i = 0, j = 0; i < luma.length; i += 1, j += 4) luma[i] = (77 * px[j] + 150 * px[j + 1] + 29 * px[j + 2]) >> 8;
    if (!capture.w) { capture.w = z.w; capture.h = z.h; }
    if (capture.frames.length === 0) postMessage({ type: 'captureFirstFrame', shotId: capture.shotId, t: frameT });
    capture.frames.push({ t: frameT, luma, rgb: rgbHalf(px, z.w, z.h) });
    return;
  }
  if (capture && frameT > capture.endT) {
    const c = capture; capture = null;
    postMessage({ type: 'captureProcessingStarted', shotId: c.shotId, frameCount: c.frames.length });
    const started = performance.now();
    const result = analyzeCapturedFrames(c.frames, c.w, c.h, c.roi, c.player, C);
    result.stats.processMs = performance.now() - started;
    analyzer.reset();
    const retained = {
      shotId: c.shotId, width: c.w, height: c.h, roi: c.roi, player: c.player,
      stats: result.stats, frames: c.frames,
    };
    retainedCaptures.push(retained);
    if (retainedCaptures.length > 3) retainedCaptures.shift();
    const stills = selectCaptureStills(c.frames, 5).filter((still) => still.rgb).map((still) => ({
      index: still.index, label: still.label, t: still.t,
      width: Math.max(1, Math.floor(c.w / 2)), height: Math.max(1, Math.floor(c.h / 2)),
      rgb: new Uint8Array(still.rgb),
    }));
    const transfer = stills.map((still) => still.rgb.buffer);
    const retainedSummary = retainedCaptures.map((shot) => ({
      shotId: shot.shotId, frameCount: shot.frames.length, width: shot.width, height: shot.height,
      captureMs: shot.stats.captureMs || 0, bytesRetained: shot.stats.bytesRetained || 0,
    }));
    postMessage({ type: 'captureResult', shotId: c.shotId, width: c.w, height: c.h, roi: c.roi, stills, frames: result.frames, stats: result.stats, retainedCaptures: retainedSummary }, transfer);
  }
  // The live ROI may have been cleared when the round transitioned to POST_ROUND.
  // The shot capture above owns its frozen ROI; normal analysis resumes only with a live ROI.
  if (!roi) return;
  const liveZ = frameRoi === roi ? z : analysisSize(vw, vh, roi, C);
  if (frameRoi !== roi) {
    if (!canvas || canvas.width !== liveZ.w || canvas.height !== liveZ.h) {
      canvas = new OffscreenCanvas(liveZ.w, liveZ.h);
      g = canvas.getContext('2d', { willReadFrequently: true });
    }
    g.drawImage(frame, liveZ.sx, liveZ.sy, liveZ.sw, liveZ.sh, 0, 0, liveZ.w, liveZ.h);
  }
  const livePx = frameRoi === roi ? px : g.getImageData(0, 0, liveZ.w, liveZ.h).data;
  const f = analyzer.run(livePx, liveZ.w, liveZ.h, roi, player, frameT);
  const ms = performance.now() - t0;
  msAvg = msAvg ? 0.9 * msAvg + 0.1 * ms : ms;
  lastW = liveZ.w; lastH = liveZ.h;
  f.ms = ms;
  postMessage({ type: 'frame', f });
  n += 1;
  const now = performance.now();
  if (now - fpsT >= 1000) {
    fps = (n * 1000) / (now - fpsT);
    n = 0; fpsT = now;
    postMessage({ type: 'info', info: { fps, ms: msAvg, w: lastW, h: lastH } });
  }
}

async function loop(readable) {
  const reader = readable.getReader();
  try {
    while (!stopped) {
      const { value: frame, done } = await reader.read();
      if (done) break;
      try { handle(frame); } finally { frame.close(); }
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    originShift = performance.timeOrigin - m.timeOrigin;
    roi = m.roi || null;
    player = m.player || null;
    fpsT = performance.now();
    loop(m.readable);
  } else if (m.type === 'roi') {
    roi = m.roi;
    analyzer.reset();
  } else if (m.type === 'player') {
    player = m.player;
  } else if (m.type === 'capture') {
    capture = { startT: m.startT, endT: m.endT, shotId: m.shotId ?? null, frames: [], w: 0, h: 0, roi: m.roi ? { ...m.roi } : (roi ? { ...roi } : null), player: m.player ? { ...m.player } : (player ? { ...player } : null) };
  } else if (m.type === 'reset') {
    capture = null;
    analyzer.reset();
  } else if (m.type === 'clearRetained') {
    retainedCaptures = [];
    postMessage({ type: 'retainedCapturesCleared' });
  } else if (m.type === 'stop') {
    stopped = true;
  }
};
