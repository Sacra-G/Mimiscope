/*
 * Mimiscope DSP core — マイク音声と参照音声の両方に「同じ」処理をかけるための共通モジュール。
 * Worker からは importScripts、Node のテストからは require で読む。DOM には依存しない。
 *
 * 特徴量の定義（Phase 1）
 *  - RMS   : 直近 RMS_SEC 秒の矩形窓での二乗平均平方根。単位 dBFS = 20·log10(rms)。
 *            フルスケール正弦波は -3.01 dBFS、無音は -Infinity（表示側で下限を付ける）。
 *  - F0    : YIN（de Cheveigné & Kawahara 2002）。差分関数 → 累積平均正規化 → 閾値 YIN_THRESHOLD
 *            を最初に下回る谷 → 放物線補間。単位 Hz。探索範囲 F0_MIN〜F0_MAX Hz。
 *            閾値を下回る谷が無い／RMS がゲート未満なら f0 = null（推測値で埋めない）。
 *  - aperiodicity : YIN の正規化差分 d'(τ) の値（0〜1、小さいほど周期的）。
 *  - オクターブ補正 : 過去 7 フレームの生 F0 の中央値に対し 1.8 倍超なら ÷2、0.56 倍未満なら ×2。
 *            補正したフレームは octaveFixed = true。生値は f0Raw に残す。
 *  - スペクトル : 4096 点 Hann 窓 FFT。dB = 10·log10(|X|²) − 20·log10(N/4)。
 *            この正規化で振幅 A の正弦波のピークが 20·log10(A) dBFS になる。SPEC_MAX_HZ まで保持。
 *  - スペクトル重心 : 同じ FFT のパワー |X|² を重みにした周波数の平均 Σf·P / ΣP。範囲は
 *            CENTROID_MIN_HZ〜SPEC_MAX_HZ（直流付近の雑音を除く）。単位 Hz。RMS がゲート未満なら null。
 */
(function (root) {
  const FFT_N = 4096;
  const RMS_SEC = 0.04;
  const YIN_WIN_SEC = 0.025;
  const YIN_THRESHOLD = 0.15;
  const F0_MIN = 70, F0_MAX = 1000;
  const RMS_GATE_DB = -55;
  const SPEC_MAX_HZ = 8000;
  const CENTROID_MIN_HZ = 50;

  function makeFFT(N) {
    const lv = Math.round(Math.log2(N));
    const rev = new Uint32Array(N), cos = new Float32Array(N / 2), sin = new Float32Array(N / 2);
    for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < lv; b++) r |= ((i >> b) & 1) << (lv - 1 - b); rev[i] = r; }
    for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N); }
    return (re, im) => {
      for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (let s = 2; s <= N; s <<= 1) {
        const h = s >> 1, st = N / s;
        for (let i = 0; i < N; i += s) for (let k = 0; k < h; k++) {
          const c = cos[k * st], sn = sin[k * st], a = i + k, b = a + h;
          const tr = re[b] * c - im[b] * sn, ti = re[b] * sn + im[b] * c;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    };
  }

  // YIN on x[0 .. W+tauMax). Returns {f0, ap} (f0 null when no dip under threshold).
  function yin(x, W, tauMin, tauMax, sr, d, cm) {
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < W; j++) { const v = x[j] - x[j + tau]; s += v * v; }
      d[tau] = s;
    }
    cm[0] = 1; let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) { run += d[tau]; cm[tau] = run > 0 ? d[tau] * tau / run : 1; }
    let tau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (cm[t] < YIN_THRESHOLD) { while (t + 1 <= tauMax && cm[t + 1] < cm[t]) t++; tau = t; break; }
    }
    if (tau < 0) {
      let mn = 1; for (let t = tauMin; t <= tauMax; t++) if (cm[t] < mn) mn = cm[t];
      return { f0: null, ap: mn };
    }
    let ft = tau;
    if (tau > 1 && tau < tauMax) {
      const a = cm[tau - 1], b = cm[tau], c = cm[tau + 1], den = a - 2 * b + c;
      if (den !== 0) ft = tau + 0.5 * (a - c) / den;
    }
    return { f0: sr / ft, ap: cm[tau] };
  }

  function createAnalyzer(sr) {
    const N = FFT_N;
    const ring = new Float32Array(N); let w = 0, filled = 0;
    const lin = new Float32Array(N);
    const fft = makeFFT(N);
    const hann = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
    const re = new Float32Array(N), im = new Float32Array(N);
    const binHz = sr / N, nb = Math.min(N / 2, Math.ceil(SPEC_MAX_HZ / binHz));
    const norm = 20 * Math.log10(N / 4);
    const rmsLen = Math.min(N, Math.round(sr * RMS_SEC));
    const yW = Math.round(sr * YIN_WIN_SEC);
    const tauMin = Math.max(2, Math.floor(sr / F0_MAX));
    const tauMax = Math.min(N - yW - 2, Math.ceil(sr / F0_MIN));
    const d = new Float32Array(tauMax + 2), cm = new Float32Array(tauMax + 2);
    const hist = []; // raw f0 of recent voiced frames

    function push(samples) {
      for (let i = 0; i < samples.length; i++) { ring[w] = samples[i]; w = (w + 1) % N; }
      filled = Math.min(N, filled + samples.length);
    }

    function frame() {
      if (filled < N) return null;
      for (let i = 0; i < N; i++) lin[i] = ring[(w + i) % N]; // oldest → newest

      // RMS
      let ss = 0; for (let i = N - rmsLen; i < N; i++) ss += lin[i] * lin[i];
      const rms = Math.sqrt(ss / rmsLen), rmsDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;

      // YIN on the newest yW + tauMax samples
      const start = N - (yW + tauMax + 1);
      const r = yin(lin.subarray(start), yW, tauMin, tauMax, sr, d, cm);
      let f0 = r.f0, f0Raw = r.f0, octaveFixed = false;
      const voiced = f0 !== null && rmsDb > RMS_GATE_DB && f0 >= F0_MIN && f0 <= F0_MAX;
      if (!voiced) { f0 = null; f0Raw = r.f0 !== null && rmsDb > RMS_GATE_DB ? r.f0 : null; hist.length = 0; }
      else {
        if (hist.length >= 3) {
          const s = hist.slice().sort((a, b) => a - b), med = s[s.length >> 1], q = f0 / med;
          if (q > 1.8) { f0 /= 2; octaveFixed = true; } else if (q < 0.56) { f0 *= 2; octaveFixed = true; }
        }
        hist.push(f0Raw); if (hist.length > 7) hist.shift();
      }

      // Spectrum
      for (let i = 0; i < N; i++) { re[i] = lin[i] * hann[i]; im[i] = 0; }
      fft(re, im);
      const spec = new Float32Array(nb);
      let pw = 0, pf = 0;
      const cb0 = Math.ceil(CENTROID_MIN_HZ / binHz);
      for (let b = 0; b < nb; b++) {
        const p = re[b] * re[b] + im[b] * im[b];
        spec[b] = 10 * Math.log10(p + 1e-20) - norm;
        if (b >= cb0) { pw += p; pf += p * b * binHz; }
      }
      const centroid = rmsDb > RMS_GATE_DB && pw > 0 ? pf / pw : null;

      return { rms, rmsDb, f0: voiced ? f0 : null, f0Raw, voiced, octaveFixed, aperiodicity: r.ap, centroid, spec, binHz };
    }

    return { push, frame, info: { sr, N, binHz, nb, rmsLen, yW, tauMin, tauMax } };
  }

  const api = {
    createAnalyzer, makeFFT,
    CONST: { FFT_N, RMS_SEC, YIN_WIN_SEC, YIN_THRESHOLD, F0_MIN, F0_MAX, RMS_GATE_DB, SPEC_MAX_HZ, CENTROID_MIN_HZ },
  };
  root.MimiDSP = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
