// 解析 Worker：AudioWorklet から HOP ごとのサンプルを受け、特徴量を計算してメインへ送る。
// メインスレッドは描画だけを担当する（解析頻度 ≒ sr/HOP Hz と描画 FPS は独立）。
importScripts('dsp.js');

let A = null, sr = 48000, frames = 0, busyMs = 0, lastReport = 0;

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    sr = m.sampleRate;
    A = MimiDSP.createAnalyzer(sr);
    frames = 0; busyMs = 0; lastReport = performance.now();
    m.port.onmessage = onAudio;
    self.postMessage({ type: 'ready', info: A.info, consts: MimiDSP.CONST });
  }
};

function onAudio(e) {
  if (!A) return;
  const t0 = performance.now();
  A.push(e.data.samples);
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
