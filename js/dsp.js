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
 *
 * 特徴量の定義（Phase 3：音色）
 *  - MFCC  : 直近 25ms・プリエンファシス 0.97・Hamming 窓・2048 点 FFT のパワー → 26 本のメルフィルタ
 *            （0〜min(8000, sr/2) Hz、三角）→ 自然対数 → 直交 DCT-II。c0〜c12 の 13 次元。単位なし。
 *            RMS がゲート未満なら null。
 *  - F1〜F4 : LPC。sr/D ≈ 11kHz に間引き（窓付き sinc の低域通過、遮断 0.45·fs'）→ 30ms Hamming 窓 →
 *            プリエンファシス（50Hz から）→ 自己相関法・Levinson-Durbin（次数 10）→ 多項式の根。
 *            周波数 = arg(z)·fs'/2π、帯域幅 = −ln|z|·fs'/π。90Hz 超・帯域幅 400Hz 未満を低い順に F1〜F4。
 *            足りなければ残りは null。有声フレームのみ。単位 Hz。
 *  - Spectral Tilt : 4096 点スペクトル上の第 h 倍音（h·F0 ± 3% の最大 dB）を、log2(h·F0) に対して
 *            最小二乗で直線回帰した傾き。5000Hz までの倍音、3 本以上で計算。単位 dB/oct。有声のみ。
 *  - HNR   : 自己相関法（簡易）。F0 の周期 τ の前後 ±1 サンプルで、直近 3 周期ぶんの正規化相互相関
 *            r の最大値を取り、10·log10(r / (1−r))。r は 0.9999 で頭打ち（最大 40dB）。単位 dB。有声のみ。
 *  - Jitter / Shimmer（local）: 直近 0.4 秒がすべて有声のとき、波形の正のピークを 1 周期ずつ追跡
 *            （前の周期の 0.75〜1.25 倍の範囲で次のピーク、放物線補間）。周期 T_i と各ピークの
 *            振幅 A_i（放物線補間した値）から、Jitter = mean|T_i − T_{i+1}| / mean T × 100、
 *            Shimmer = mean|A_i − A_{i+1}| / mean A × 100。10 周期以上で計算。単位 %。
 *            約 4 フレームごとに再計算し、有声が途切れたら null。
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


  // ======================= Phase 3: timbre =======================
  const MFCC_WIN_SEC = 0.025, MFCC_N = 13, MEL_BANDS = 26, PRE_EMPH = 0.97;
  const LPC_FS = 11025, LPC_ORDER = 10, LPC_WIN_SEC = 0.03, FORMANT_MIN_HZ = 90, FORMANT_MAX_BW = 400;
  const TILT_MAX_HZ = 5000, HNR_PERIODS = 3, JS_SEC = 0.4, JS_EVERY = 4, JS_MIN_CYCLES = 10;

  const hz2mel = (f) => 2595 * Math.log10(1 + f / 700), mel2hz = (m) => 700 * (10 ** (m / 2595) - 1);

  function makeMel(nfft, sr, nMel, fmax) {
    const nb = nfft / 2 + 1, m0 = hz2mel(0), m1 = hz2mel(fmax), pts = [];
    for (let i = 0; i < nMel + 2; i++) pts.push(mel2hz(m0 + (m1 - m0) * i / (nMel + 1)) * nfft / sr);
    const filt = [];
    for (let m = 1; m <= nMel; m++) {
      const a = pts[m - 1], b = pts[m], c = pts[m + 1], lo = Math.max(0, Math.floor(a)), hi = Math.min(nb - 1, Math.ceil(c)), w = [];
      for (let k = lo; k <= hi; k++) w.push(k < b ? Math.max(0, (k - a) / (b - a)) : Math.max(0, (c - k) / (c - b)));
      filt.push({ lo, w });
    }
    return filt;
  }
  function dct2(x, nOut) { // orthonormal DCT-II
    const N = x.length, out = new Float32Array(nOut);
    for (let k = 0; k < nOut; k++) {
      let s = 0; for (let n = 0; n < N; n++) s += x[n] * Math.cos(Math.PI * k * (2 * n + 1) / (2 * N));
      out[k] = s * Math.sqrt((k === 0 ? 1 : 2) / N);
    }
    return out;
  }
  function levinson(r, p) {
    const a = new Float64Array(p + 1); a[0] = 1; let e = r[0];
    if (!(e > 0)) return null;
    for (let i = 1; i <= p; i++) {
      let acc = r[i]; for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
      const k = -acc / e, prev = a.slice();
      for (let j = 1; j < i; j++) a[j] = prev[j] + k * prev[i - j];
      a[i] = k; e *= 1 - k * k; if (!(e > 0)) return null;
    }
    return a;
  }
  // roots of z^p + a1 z^(p-1) + ... + ap  (Durand–Kerner)
  function polyRoots(a) {
    const p = a.length - 1, re = new Float64Array(p), im = new Float64Array(p);
    for (let i = 0; i < p; i++) { const th = 2 * Math.PI * i / p + 0.4; re[i] = 0.9 * Math.cos(th); im[i] = 0.9 * Math.sin(th); }
    for (let it = 0; it < 200; it++) {
      let delta = 0;
      for (let i = 0; i < p; i++) {
        // evaluate polynomial at z_i (Horner)
        let vr = 1, vi = 0;
        for (let k = 1; k <= p; k++) { const tr = vr * re[i] - vi * im[i] + a[k], ti = vr * im[i] + vi * re[i]; vr = tr; vi = ti; }
        let dr = 1, di = 0;
        for (let j = 0; j < p; j++) if (j !== i) { const xr = re[i] - re[j], xi = im[i] - im[j], tr = dr * xr - di * xi, ti = dr * xi + di * xr; dr = tr; di = ti; }
        const den = dr * dr + di * di || 1e-30, qr = (vr * dr + vi * di) / den, qi = (vi * dr - vr * di) / den;
        re[i] -= qr; im[i] -= qi; delta = Math.max(delta, Math.abs(qr) + Math.abs(qi));
      }
      if (delta < 1e-10) break;
    }
    return { re, im };
  }

  function createTimbre(sr) {
    // MFCC
    const mL = Math.round(sr * MFCC_WIN_SEC); let mN = 1; while (mN < mL) mN <<= 1;
    const mfft = makeFFT(mN), mRe = new Float32Array(mN), mIm = new Float32Array(mN);
    const ham = (L) => new Float32Array(L).map((_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (L - 1)));
    const mWin = ham(mL), mel = makeMel(mN, sr, MEL_BANDS, Math.min(8000, sr / 2)), logE = new Float32Array(MEL_BANDS);
    // LPC
    const D = Math.max(1, Math.round(sr / LPC_FS)), fsd = sr / D, lL = Math.round(fsd * LPC_WIN_SEC), lWin = ham(lL);
    const TAPS = 32, fc = 0.45 * fsd / sr, lp = new Float32Array(2 * TAPS + 1);
    { let sum = 0; for (let i = -TAPS; i <= TAPS; i++) { const x = i === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * i) / (Math.PI * i); const w = 0.42 + 0.5 * Math.cos(Math.PI * i / TAPS) + 0.08 * Math.cos(2 * Math.PI * i / TAPS); lp[i + TAPS] = x * w; sum += x * w; } for (let i = 0; i < lp.length; i++) lp[i] /= sum; }
    const lpcNeed = lL * D + 2 * TAPS + 1, preF = Math.exp(-2 * Math.PI * 50 / fsd);
    const dec = new Float32Array(lL);
    // Jitter/Shimmer long buffer
    const LL = Math.round(sr * (JS_SEC + 0.1)), longBuf = new Float32Array(LL); let lw = 0, lfill = 0;
    const jsNeedFrames = Math.ceil(JS_SEC * sr / 512);
    let voicedRun = 0, f0s = [], frameNo = 0, lastJS = null;

    function pushLong(samples) { for (let i = 0; i < samples.length; i++) { longBuf[lw] = samples[i]; lw = (lw + 1) % LL; } lfill = Math.min(LL, lfill + samples.length); }

    function mfcc(lin, N) {
      const o = N - mL;
      for (let i = 0; i < mN; i++) { if (i < mL) { const x = lin[o + i] - PRE_EMPH * lin[o + i - 1]; mRe[i] = x * mWin[i]; } else mRe[i] = 0; mIm[i] = 0; }
      mfft(mRe, mIm);
      for (let m = 0; m < MEL_BANDS; m++) { const f = mel[m]; let e = 0; for (let j = 0; j < f.w.length; j++) { const k = f.lo + j; e += f.w[j] * (mRe[k] * mRe[k] + mIm[k] * mIm[k]); } logE[m] = Math.log(e + 1e-10); }
      return dct2(logE, MFCC_N);
    }

    function formants(lin, N) {
      if (lpcNeed > N) return null;
      const base = N - lL * D - TAPS;
      for (let n = 0; n < lL; n++) { const c = base + n * D; let s = 0; for (let t = -TAPS; t <= TAPS; t++) s += lp[t + TAPS] * lin[c + t]; dec[n] = s; }
      const x = new Float64Array(lL);
      for (let n = lL - 1; n >= 1; n--) x[n] = (dec[n] - preF * dec[n - 1]) * lWin[n]; x[0] = dec[0] * lWin[0];
      const r = new Float64Array(LPC_ORDER + 1);
      for (let k = 0; k <= LPC_ORDER; k++) { let s = 0; for (let n = k; n < lL; n++) s += x[n] * x[n - k]; r[k] = s; }
      r[0] *= 1 + 1e-9; // tiny lag-0 bias for numerical safety
      const a = levinson(r, LPC_ORDER); if (!a) return null;
      const rt = polyRoots(a), out = [];
      for (let i = 0; i < LPC_ORDER; i++) {
        if (rt.im[i] <= 0) continue;
        const f = Math.atan2(rt.im[i], rt.re[i]) * fsd / (2 * Math.PI), mag = Math.hypot(rt.re[i], rt.im[i]), bw = -Math.log(mag) * fsd / Math.PI;
        if (f > FORMANT_MIN_HZ && f < fsd / 2 - 50 && bw > 0 && bw < FORMANT_MAX_BW) out.push([f, bw]);
      }
      out.sort((p, q) => p[0] - q[0]);
      const F = [null, null, null, null], B = [null, null, null, null];
      for (let i = 0; i < 4 && i < out.length; i++) { F[i] = out[i][0]; B[i] = out[i][1]; }
      return { F, B };
    }

    function tilt(spec, binHz, nb, f0) {
      const xs = [], ys = [];
      for (let h = 1; h * f0 <= Math.min(TILT_MAX_HZ, nb * binHz - binHz); h++) {
        const fh = h * f0, c = Math.round(fh / binHz), w = Math.max(2, Math.round(0.03 * fh / binHz));
        let bv = -1e9; for (let i = Math.max(1, c - w); i <= Math.min(nb - 1, c + w); i++) if (spec[i] > bv) bv = spec[i];
        xs.push(Math.log2(fh)); ys.push(bv);
      }
      if (xs.length < 3) return null;
      const n = xs.length, mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
      let sxy = 0, sxx = 0; for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
      return sxx > 0 ? sxy / sxx : null;
    }

    function hnr(lin, N, f0) {
      const tau = sr / f0, t0 = Math.round(tau), W = Math.min(N - t0 - 3, Math.round(HNR_PERIODS * tau));
      if (W < t0) return null;
      let best = -1;
      for (let T = t0 - 1; T <= t0 + 1; T++) {
        const s = N - W - T; let xy = 0, xx = 0, yy = 0;
        for (let j = 0; j < W; j++) { const a = lin[s + j], b = lin[s + j + T]; xy += a * b; xx += a * a; yy += b * b; }
        const r = xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0; if (r > best) best = r;
      }
      const r = Math.min(0.9999, Math.max(1e-4, best));
      return 10 * Math.log10(r / (1 - r));
    }

    function jitterShimmer() {
      const M = Math.round(JS_SEC * sr); if (lfill < M) return null;
      const x = new Float32Array(M); for (let i = 0; i < M; i++) x[i] = longBuf[(lw - M + i + LL) % LL];
      const s = f0s.slice(-jsNeedFrames).sort((a, b) => a - b), T0 = sr / s[s.length >> 1];
      let p = 0, bv = -1e9; for (let i = 0; i < Math.min(M, Math.round(1.2 * T0)); i++) if (x[i] > bv) { bv = x[i]; p = i; }
      const peaks = [refine(x, p)]; let T = T0;
      while (true) {
        const a = Math.round(peaks[peaks.length - 1] + 0.75 * T), b = Math.round(peaks[peaks.length - 1] + 1.25 * T);
        if (b >= M - 1) break;
        let q = a, qv = -1e9; for (let i = a; i <= b; i++) if (x[i] > qv) { qv = x[i]; q = i; }
        const pq = refine(x, q); T = pq - peaks[peaks.length - 1]; peaks.push(pq);
      }
      if (peaks.length < JS_MIN_CYCLES + 1) return null;
      const Ts = [], As = [];
      for (let i = 0; i + 1 < peaks.length; i++) {
        Ts.push(peaks[i + 1] - peaks[i]);
        As.push(peakVal(x, peaks[i]));
      }
      const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
      const md = (v) => { let s2 = 0; for (let i = 0; i + 1 < v.length; i++) s2 += Math.abs(v[i] - v[i + 1]); return s2 / (v.length - 1); };
      const mT = mean(Ts), mA = mean(As);
      if (!(mT > 0 && mA > 0)) return null;
      return { jitter: md(Ts) / mT * 100, shimmer: md(As) / mA * 100, cycles: Ts.length };
    }
    function peakVal(x, p) { const i = Math.round(p); if (i <= 0 || i >= x.length - 1) return x[i]; const a = x[i - 1], b = x[i], c = x[i + 1], d = p - i; return b + 0.5 * d * (c - a) + 0.5 * d * d * (a - 2 * b + c); }
    function refine(x, i) { if (i <= 0 || i >= x.length - 1) return i; const a = x[i - 1], b = x[i], c = x[i + 1], d = a - 2 * b + c; return d === 0 ? i : i + 0.5 * (a - c) / d; }

    function compute(lin, N, fr) {
      frameNo++;
      const active = fr.rmsDb > RMS_GATE_DB;
      const out = { mfcc: active ? mfcc(lin, N) : null, formants: null, bandwidths: null, tilt: null, hnr: null, jitter: null, shimmer: null };
      if (fr.voiced) {
        voicedRun++; f0s.push(fr.f0); if (f0s.length > 64) f0s.shift();
        const fm = formants(lin, N); if (fm) { out.formants = fm.F; out.bandwidths = fm.B; }
        out.tilt = tilt(fr.spec, fr.binHz, fr.spec.length, fr.f0);
        out.hnr = hnr(lin, N, fr.f0);
        if (voicedRun >= jsNeedFrames) {
          if (frameNo % JS_EVERY === 0 || !lastJS) lastJS = jitterShimmer();
          if (lastJS) { out.jitter = lastJS.jitter; out.shimmer = lastJS.shimmer; }
        }
      } else { voicedRun = 0; f0s = []; lastJS = null; }
      return out;
    }
    return { pushLong, compute, info: { mfccWin: mL, mfccN: mN, lpcFs: fsd, lpcDecim: D } };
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
    const timbre = createTimbre(sr);

    function push(samples) {
      for (let i = 0; i < samples.length; i++) { ring[w] = samples[i]; w = (w + 1) % N; }
      filled = Math.min(N, filled + samples.length);
      timbre.pushLong(samples);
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

      const base = { rms, rmsDb, f0: voiced ? f0 : null, f0Raw, voiced, octaveFixed, aperiodicity: r.ap, centroid, spec, binHz };
      return Object.assign(base, timbre.compute(lin, N, base));
    }

    return { push, frame, info: Object.assign({ sr, N, binHz, nb, rmsLen, yW, tauMin, tauMax }, timbre.info) };
  }

  const api = {
    createAnalyzer, makeFFT,
    CONST: { FFT_N, RMS_SEC, YIN_WIN_SEC, YIN_THRESHOLD, F0_MIN, F0_MAX, RMS_GATE_DB, SPEC_MAX_HZ, CENTROID_MIN_HZ,
      MFCC_WIN_SEC, MFCC_N, MEL_BANDS, PRE_EMPH, LPC_FS, LPC_ORDER, LPC_WIN_SEC, FORMANT_MIN_HZ, FORMANT_MAX_BW, TILT_MAX_HZ, HNR_PERIODS, JS_SEC, JS_MIN_CYCLES },
  };
  root.MimiDSP = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
