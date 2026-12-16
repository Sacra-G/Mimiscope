// 解析 Worker：AudioWorklet から HOP ごとのサンプルを受け、特徴量を計算してメインへ送る。
// メインスレッドは描画だけを担当する（解析頻度 ≒ sr/HOP Hz と描画 FPS は独立）。
// 'offline' モードでは、参照音声（お手本）にマイクと「同じ」 MimiDSP をそのままかける。
importScripts('dsp.js');

const HOP = 512;
let A = null, sr = 48000, frames = 0, busyMs = 0, lastReport = 0;
let take = null; // { chunks: [], startFrame }

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    sr = m.sampleRate;
    A = MimiDSP.createAnalyzer(sr);
    frames = 0; busyMs = 0; lastReport = performance.now();
    m.port.onmessage = onAudio;
    self.postMessage({ type: 'ready', info: A.info, consts: MimiDSP.CONST });
  } else if (m.type === 'takeStart') {
    take = { chunks: [], startFrame: null };
  } else if (m.type === 'takeStop') {
    if (!take) { self.postMessage({ type: 'takeAudio', samples: null }); return; }
    const n = take.chunks.reduce((s, c) => s + c.length, 0), out = new Float32Array(n);
    let o = 0; for (const c of take.chunks) { out.set(c, o); o += c.length; }
    self.postMessage({ type: 'takeAudio', samples: out, startFrame: take.startFrame, sampleRate: sr }, [out.buffer]);
    take = null;
  } else if (m.type === 'offline') {
    offline(m.samples, m.sampleRate);
  }
};

const compact = (f, t) => ({
  t, f0: f.f0, rmsDb: f.rmsDb, voiced: f.voiced, ap: f.voiced ? f.aperiodicity : null, centroid: f.centroid,
  mfcc: f.mfcc, F: f.formants, tilt: f.tilt, hnr: f.hnr, jitter: f.jitter, shimmer: f.shimmer,
});

function onAudio(e) {
  if (!A) return;
  const t0 = performance.now();
  const s = e.data.samples;
  if (take) { if (take.startFrame === null) take.startFrame = e.data.endFrame - s.length; take.chunks.push(s.slice()); }
  A.push(s);
  const f = A.frame();
  busyMs += performance.now() - t0;
  if (!f) return;
  frames++;
  f.t = e.data.endFrame / sr; // seconds on the AudioContext clock (end of window)
  f.type = 'frame';
  self.postMessage(f, [f.spec.buffer]);
  const now = performance.now();
  if (now - lastReport > 1000) {
    const sec = (now - lastReport) / 1000;
    self.postMessage({ type: 'perf', rate: frames / sec, load: busyMs / (now - lastReport) });
    frames = 0; busyMs = 0; lastReport = now;
  }
}

function offline(x, rate) {
  const B = MimiDSP.createAnalyzer(rate), out = [];
  const total = Math.floor(x.length / HOP);
  let lastP = 0;
  for (let k = 0; k < total; k++) {
    B.push(x.subarray(k * HOP, (k + 1) * HOP));
    const f = B.frame();
    if (f) out.push(compact(f, ((k + 1) * HOP) / rate));
    const p = (k + 1) / total;
    if (p - lastP > 0.02) { lastP = p; self.postMessage({ type: 'offlineProgress', p }); }
  }
  self.postMessage({ type: 'offlineDone', frames: out, hopSec: HOP / rate, sampleRate: rate, info: B.info });
}
