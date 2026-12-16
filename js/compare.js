// Phase 4：お手本（参照音声）の読み込み・同じ解析・一緒に録る・時間合わせ・誤差と区間ごとの比較。
// 解析はマイクと同じ dsp.js を別 Worker でかける（analysis-worker.js の offline モード）。
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const app = window.MimiApp, st = window.MimiState;
  const DECODE_SR = 48000, MAX_FILE_SEC = 600, MAX_SEL_SEC = 120, AHEAD_END = 0.35;
  const DTW_BAND_SEC = 1.7;

  const C = {
    ref: null,          // { name, buffer, frames, hopSec, dur }
    sel: null,          // [a, b] seconds in reference
    sync: 'dtw',
    practice: null,     // { T0, off, dur, lat, frames, src, done }
    take: null,         // { frames, audio, startFrame, sr, T0, off, lat }
    result: null,
    playCtx: null, playing: null,
  };

  // ---------------- helpers ----------------
  const fmtT = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60); return m + ':' + (s - m * 60).toFixed(1).padStart(4, '0'); };
  const compact = (f) => ({
    t: f.t, f0: f.f0, rmsDb: f.rmsDb, voiced: f.voiced, ap: f.voiced ? f.aperiodicity : null, centroid: f.centroid,
    mfcc: f.mfcc, F: f.formants, tilt: f.tilt, hnr: f.hnr, jitter: f.jitter, shimmer: f.shimmer,
  });
  const playCtx = () => app.ctx() || (C.playCtx ||= new AudioContext());
  function stopPlaying() { try { C.playing?.stop(); } catch (_) {} C.playing = null; }
  function playBuffer(buf, from, dur) {
    stopPlaying();
    const ctx = playCtx(); if (ctx.state === 'suspended') ctx.resume();
    const s = ctx.createBufferSource(); s.buffer = buf; s.connect(ctx.destination);
    s.start(ctx.currentTime + 0.05, Math.max(0, from), Math.max(0.05, dur)); C.playing = s;
    s.onended = () => { if (C.playing === s) C.playing = null; };
  }
  function decodeWith(ab) {
    const ctx = new OfflineAudioContext(1, 1, DECODE_SR);
    return new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p && p.catch) p.catch(rej); });
  }

  // MOV/MP4 で decodeAudioData が失敗したとき：mp4box.js で AAC を取り出し ADTS を付けて読む（歌声まね練習の部品）
  let mp4p = null;
  function loadMp4box() {
    if (!mp4p) mp4p = new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/mp4box@0.5.2/dist/mp4box.all.min.js'; s.onload = () => res(window.MP4Box); s.onerror = () => { mp4p = null; rej(new Error('mp4box')); }; document.head.appendChild(s); });
    return mp4p;
  }
  async function movToAdts(ab) {
    const MP4Box = await loadMp4box();
    return await new Promise((res, rej) => {
      const f = MP4Box.createFile(); let tr = null, asc = null; const frames = [];
      f.onError = (e) => rej(new Error(String(e)));
      f.onReady = (info) => {
        tr = info.audioTracks && info.audioTracks[0]; if (!tr) { rej(new Error('音声トラックがありません')); return; }
        try { const e = f.getTrackById(tr.id).mdia.minf.stbl.stsd.entries[0]; asc = e.esds.esd.descs[0].descs[0].data; } catch (_) { asc = null; }
        f.setExtractionOptions(tr.id, null, { nbSamples: 100000 }); f.start();
      };
      f.onSamples = (id, u, samples) => { for (const s of samples) frames.push(new Uint8Array(s.data)); };
      ab.fileStart = 0; f.appendBuffer(ab); f.flush();
      if (!tr) { rej(new Error('読み込めない形式です')); return; }
      const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
      let prof = 2, fi = RATES.indexOf(tr.audio.sample_rate), ch = tr.audio.channel_count || 1;
      if (asc && asc.length >= 2) { prof = asc[0] >> 3; fi = ((asc[0] & 7) << 1) | (asc[1] >> 7); ch = (asc[1] >> 3) & 15; }
      if (fi < 0) fi = 4; if (prof < 1 || prof > 4) prof = 2;
      const total = frames.reduce((s, x) => s + x.length + 7, 0), out = new Uint8Array(total); let o = 0;
      for (const fr of frames) { const L = fr.length + 7; out.set([0xFF, 0xF1, ((prof - 1) << 6) | (fi << 2) | (ch >> 2), ((ch & 3) << 6) | ((L >> 11) & 3), (L >> 3) & 0xFF, ((L & 7) << 5) | 0x1F, 0xFC], o); out.set(fr, o + 7); o += L; }
      res(out.buffer);
    });
  }

  // ---------------- load + offline analysis ----------------
  $('refFile').addEventListener('change', async (e) => {
    const file = e.target.files[0]; if (!file) return;
    e.target.value = '';
    setStatus('読み込み中…'); setBusy(true);
    try {
      const ab = await file.arrayBuffer();
      let buf;
      try { buf = await decodeWith(ab.slice(0)); } catch (_) { setStatus('動画から音声を取り出しています…'); buf = await decodeWith(await movToAdts(ab)); }
      if (buf.duration > MAX_FILE_SEC) throw new Error(`長すぎます（${MAX_FILE_SEC / 60}分まで）`);
      const mono = new Float32Array(buf.length);
      for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) mono[i] += d[i] / buf.numberOfChannels; }
      setStatus('解析中… 0%');
      const res = await analyzeOffline(mono.slice(), buf.sampleRate, (p) => setStatus(`解析中… ${Math.round(p * 100)}%（マイクと同じ計算）`));
      C.ref = { name: file.name, buffer: buf, frames: res.frames, hopSec: res.hopSec, dur: buf.duration };
      C.sel = [0, Math.min(buf.duration, MAX_SEL_SEC)];
      C.result = null; C.take = null; st.refView = null; renderResult();
      $('refName').textContent = file.name;
      const voiced = res.frames.filter((f) => f.f0).length;
      setStatus(`${fmtT(buf.duration)}・有声 ${Math.round(voiced / Math.max(1, res.frames.length) * 100)}%。図をドラッグして練習する区間を選べます。`);
      $('refTools').hidden = false;
      updateRefView();
    } catch (err) {
      setStatus('読み込めませんでした：' + (err?.message || err));
    } finally { setBusy(false); }
  });
  function analyzeOffline(samples, rate, onP) {
    return new Promise((res, rej) => {
      const w = new Worker('js/analysis-worker.js');
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'offlineProgress') onP(m.p);
        else if (m.type === 'offlineDone') { w.terminate(); res(m); }
      };
      w.onerror = (e) => { w.terminate(); rej(new Error(e.message)); };
      w.postMessage({ type: 'offline', samples, sampleRate: rate }, [samples.buffer]);
    });
  }
  $('refPick').addEventListener('click', () => $('refFile').click());
  function setStatus(t) { $('refStatus').textContent = t; }
  function setBusy(b) { for (const id of ['refPick', 'refListen', 'refPractice']) { const el = $(id); if (el) el.disabled = b; } }

  // ---------------- overview + selection ----------------
  const ov = $('refCv');
  let drag = null;
  const tOfX = (clientX) => { const r = ov.getBoundingClientRect(); return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (C.ref?.dur || 0); };
  ov.addEventListener('pointerdown', (e) => { if (!C.ref || C.practice) return; ov.setPointerCapture(e.pointerId); drag = { a: tOfX(e.clientX), x0: e.clientX }; });
  ov.addEventListener('pointermove', (e) => { if (!drag) return; const b = tOfX(e.clientX); C.sel = [Math.min(drag.a, b), Math.max(drag.a, b)]; });
  ov.addEventListener('pointerup', (e) => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x0) < 6) C.sel = phraseAround(drag.a); // tap = the phrase under the finger
    if (C.sel[1] - C.sel[0] > MAX_SEL_SEC) { C.sel[1] = C.sel[0] + MAX_SEL_SEC; app.toast('info', `区間は ${MAX_SEL_SEC} 秒までにしました`, 3000); }
    if (C.sel[1] - C.sel[0] < 0.5) C.sel[1] = Math.min(C.ref.dur, C.sel[0] + 0.5);
    drag = null; updateRefView();
  });
  $('refAll').addEventListener('click', () => { if (!C.ref) return; C.sel = [0, Math.min(C.ref.dur, MAX_SEL_SEC)]; updateRefView(); });
  function phraseAround(t) { // voiced run containing t, gaps < 0.3 s bridged, padded 0.15 s
    const F = C.ref.frames, h = C.ref.hopSec; let i = Math.max(0, Math.min(F.length - 1, Math.round(t / h)));
    let a = i, b = i, gap = 0;
    for (let k = i; k >= 0; k--) { if (F[k].f0) { a = k; gap = 0; } else if ((gap += h) > 0.3) break; }
    gap = 0; for (let k = i; k < F.length; k++) { if (F[k].f0) { b = k; gap = 0; } else if ((gap += h) > 0.3) break; }
    return [Math.max(0, F[a].t - 0.15), Math.min(C.ref.dur, F[b].t + 0.15)];
  }
  function drawOverview() {
    const c = ov, r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
    const W = Math.max(1, r.width * d | 0), H = Math.max(1, r.height * d | 0);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const g = c.getContext('2d'); g.clearRect(0, 0, W, H);
    if (!C.ref) { g.fillStyle = 'rgba(157,149,201,.7)'; g.font = `${12 * d}px "Noto Sans JP"`; g.fillText('お手本の音声・動画を読み込むと、ここに声の高さが出ます', 10 * d, H / 2); return; }
    const F = C.ref.frames, dur = C.ref.dur, x = (t) => W * t / dur;
    const lo = 36, hi = 84, y = (f) => { const m = 69 + 12 * Math.log2(f / 440); return H - 6 * d - (H - 12 * d) * (m - lo) / (hi - lo); };
    g.fillStyle = 'rgba(163,92,255,.22)';
    for (const f of F) { const a = Math.max(0, (f.rmsDb + 60) / 60); if (a > 0) g.fillRect(x(f.t), H - a * H * 0.5, Math.max(1, W / F.length + 0.5), a * H * 0.5); }
    g.fillStyle = '#59d8ff';
    for (const f of F) if (f.f0) g.fillRect(x(f.t), y(f.f0) - d, Math.max(1.2 * d, W / F.length), 2 * d);
    if (C.sel) {
      const [a, b] = C.sel; g.fillStyle = 'rgba(10,8,34,.55)'; g.fillRect(0, 0, x(a), H); g.fillRect(x(b), 0, W - x(b), H);
      g.strokeStyle = '#ff5fd2'; g.lineWidth = 2 * d; g.strokeRect(x(a), d, x(b) - x(a), H - 2 * d);
    }
    // practice cursor
    const P = C.practice, ctx = app.ctx();
    if (P && ctx) { const t = P.off + (ctx.currentTime - P.T0); if (t >= P.off) { g.fillStyle = '#fff'; g.fillRect(x(Math.min(t, P.off + P.dur)), 0, 2 * d, H); } }
    else if (C.playing && C.playStart != null) { const t = C.playStart + (playCtx().currentTime - C.playT0); g.fillStyle = 'rgba(255,255,255,.8)'; g.fillRect(x(t), 0, 2 * d, H); }
  }
  function updateRefView() {
    if (!C.ref || !C.sel) { st.refView = null; $('refSel').textContent = ''; return; }
    const [a, b] = C.sel;
    $('refSel').textContent = `区間 ${fmtT(a)}〜${fmtT(b)}（${(b - a).toFixed(1)}秒）`;
    const frames = C.ref.frames.filter((f) => f.t >= a && f.t <= b);
    if (C.practice || C.take) return; // a take keeps its own mapping
    st.refView = null; void frames;
  }
  function refViewFor(P, frames, live) {
    const toMic = (rt) => P.T0 + P.lat + (rt - P.off);
    const h = C.ref.hopSec, f0t = frames.length ? frames[0].t : 0;
    return {
      frames, toMic, live, key: 'p' + P.T0 + ':' + live,
      refAt: (micT) => { const rt = P.off + (micT - P.T0 - P.lat), i = Math.round((rt - f0t) / h); return frames[i] && Math.abs(frames[i].t - rt) < h ? frames[i] : null; },
    };
  }

  // ---------------- listen ----------------
  $('refListen').addEventListener('click', () => {
    if (!C.ref || C.practice) return;
    if (C.playing) { stopPlaying(); return; }
    const [a, b] = C.sel; playBuffer(C.ref.buffer, a, b - a); C.playStart = a; C.playT0 = playCtx().currentTime + 0.05;
  });

  // ---------------- practice: play reference + record take on one clock ----------------
  $('refPractice').addEventListener('click', async () => {
    if (!C.ref) return;
    if (C.practice) { await finishPractice('stopped'); return; }
    stopPlaying();
    if (!(await app.start())) return;
    const ctx = app.ctx(), w = app.worker();
    const [a, b] = C.sel, dur = b - a;
    const lat = Number($('latMs').value) / 1000;
    const T0 = ctx.currentTime + 0.4;
    const src = ctx.createBufferSource(); src.buffer = C.ref.buffer; src.connect(ctx.destination); src.start(T0, a, dur);
    const frames = C.ref.frames.filter((f) => f.t >= a && f.t <= b);
    C.practice = { T0, off: a, dur, lat, frames: [], refFrames: frames, src, end: T0 + lat + dur + AHEAD_END };
    C.result = null; renderResult();
    w.postMessage({ type: 'takeStart' });
    st.refView = refViewFor(C.practice, frames, true);
    $('refPractice').classList.add('on'); $('refPracticeLbl').textContent = '止める';
    setStatus('3, 2, 1… お手本に合わせて声を出してください（イヤホン推奨）');
  });

  let takeWaiter = null;
  window.MimiHooks = {
    onFrame(m) {
      const P = C.practice; if (!P) return;
      if (m.t >= P.T0 + P.lat - 0.05 && m.t <= P.end) P.frames.push(compact(m));
      if (m.t > P.end && !P.finishing) finishPractice('done');
    },
    onTakeAudio(m) { if (takeWaiter) { takeWaiter(m); takeWaiter = null; } },
    async beforeStop() { if (C.practice) await finishPractice('stopped'); },
  };
  async function finishPractice(why) {
    const P = C.practice; if (!P || P.finishing) return; P.finishing = true;
    try { P.src.stop(); } catch (_) {}
    const w = app.worker();
    const audio = w ? await new Promise((res) => { takeWaiter = res; w.postMessage({ type: 'takeStop' }); setTimeout(() => { if (takeWaiter) { takeWaiter = null; res(null); } }, 1500); }) : null;
    C.practice = null; updateRefView();
    $('refPractice').classList.remove('on'); $('refPracticeLbl').textContent = '一緒に録る';
    C.take = { frames: P.frames, audio: audio && audio.samples ? audio : null, T0: P.T0, off: P.off, lat: P.lat, dur: P.dur, refFrames: P.refFrames };
    st.refView = refViewFor(P, P.refFrames, false);
    if (P.frames.length < 10) { setStatus('声がほとんど録れませんでした'); return; }
    setStatus(why === 'done' ? '録り終わりました。下に比較結果を出しました。' : '途中で止めました。録れた部分で比較しました。');
    compute(); renderResult();
  }

  // ---------------- alignment ----------------
  const semi = (f) => 69 + 12 * Math.log2(f / 440);
  function frameDist(r, t) {
    let d = 0;
    const rv = !!r.f0, tv = !!t.f0;
    if (rv && tv) d += Math.min(12, Math.abs(semi(r.f0) - semi(t.f0))) / 3; else if (rv !== tv) d += 1.5;
    if (r.mfcc && t.mfcc) { let s = 0; for (let k = 1; k <= 12; k++) s += (r.mfcc[k] - t.mfcc[k]) ** 2; d += Math.sqrt(s) / 15; }
    else if (!!r.mfcc !== !!t.mfcc) d += 1;
    return d;
  }
  // returns, for every reference frame i, the list of matched take indices
  function alignClock(R, T, tk) {
    const hop = T.length > 1 ? (T[T.length - 1].t - T[0].t) / (T.length - 1) : 0.01;
    return R.map((r) => { const mt = tk.T0 + tk.lat + (r.t - tk.off), j = Math.round((mt - T[0].t) / hop); return j >= 0 && j < T.length ? [j] : []; });
  }
  function alignDTW(R, T, tk) {
    const n = R.length, m = T.length; if (!n || !m) return R.map(() => []);
    const hop = (T[m - 1].t - T[0].t) / Math.max(1, m - 1) || 0.01;
    const W = Math.max(20, Math.round(DTW_BAND_SEC / hop)), BW = 2 * W + 1;
    const center = R.map((r) => Math.round((tk.T0 + tk.lat + (r.t - tk.off) - T[0].t) / hop));
    const D = new Float32Array(n * BW).fill(Infinity), dir = new Uint8Array(n * BW);
    const at = (i, j) => { const k = j - center[i] + W; return k >= 0 && k < BW ? i * BW + k : -1; };
    for (let i = 0; i < n; i++) {
      const j0 = Math.max(0, center[i] - W), j1 = Math.min(m - 1, center[i] + W);
      for (let j = j0; j <= j1; j++) {
        const c = frameDist(R[i], T[j]), idx = at(i, j);
        if (i === 0) { D[idx] = c; dir[idx] = 0; continue; } // free start anywhere in the band
        let best = Infinity, bd = 0;
        if (i > 0) { const p = at(i - 1, j - 1); if (j > 0 && p >= 0 && D[p] < best) { best = D[p]; bd = 1; } const q = at(i - 1, j); if (q >= 0 && D[q] < best) { best = D[q]; bd = 2; } }
        if (j > j0) { const q = at(i, j - 1); if (q >= 0 && D[q] < best) { best = D[q]; bd = 3; } }
        D[idx] = best + c; dir[idx] = bd;
      }
    }
    // free end on the last row
    let jEnd = -1, bv = Infinity;
    for (let j = Math.max(0, center[n - 1] - W); j <= Math.min(m - 1, center[n - 1] + W); j++) { const v = D[at(n - 1, j)]; if (v < bv) { bv = v; jEnd = j; } }
    const match = R.map(() => []);
    if (jEnd < 0 || !isFinite(bv)) return alignClock(R, T, tk);
    let i = n - 1, j = jEnd;
    while (i >= 0 && j >= 0) {
      match[i].push(j); const k = at(i, j); if (k < 0) break; const s = dir[k];
      if (s === 0) break; if (s === 1) { i--; j--; } else if (s === 2) i--; else j--;
    }
    return match;
  }

  // ---------------- errors ----------------
  const FEATS = [
    { key: 'f0', name: '声の高さ', tech: 'F0', kind: 'cent', get: (f) => f.f0 },
    { key: 'centroid', name: '声の明るさ', tech: 'スペクトル重心', kind: 'ratio', get: (f) => (f.f0 ? f.centroid : null) },
    { key: 'F1', name: '口の開き', tech: 'F1', kind: 'ratio', get: (f) => f.F && f.F[0] },
    { key: 'F2', name: '舌の前後', tech: 'F2', kind: 'ratio', get: (f) => f.F && f.F[1] },
    { key: 'mfcc', name: '声色の近さ', tech: 'MFCC 距離', kind: 'dist', get: (f) => (f.f0 ? f.mfcc : null) },
    { key: 'rms', name: '強弱の付け方', tech: 'RMS の形', kind: 'shape', get: (f) => (f.f0 ? f.rmsDb : null) },
    { key: 'tilt', name: '柔らかさ', tech: 'Spectral Tilt', kind: 'diff', unit: 'dB/oct', get: (f) => f.tilt },
    { key: 'hnr', name: '澄み具合', tech: 'HNR', kind: 'diff', unit: 'dB', get: (f) => f.hnr },
    { key: 'jitter', name: '高さの揺れ', tech: 'Jitter', kind: 'diff', unit: 'pt', get: (f) => f.jitter },
    { key: 'shimmer', name: '大きさの揺れ', tech: 'Shimmer', kind: 'diff', unit: 'pt', get: (f) => f.shimmer },
  ];
  const meanOf = (v) => v.reduce((a, b) => a + b, 0) / v.length;
  function takeValue(T, js, F) { // mean of valid values among matched take frames
    const vals = []; for (const j of js) { const v = F.get(T[j]); if (v != null && (F.kind === 'dist' || isFinite(v))) vals.push(v); }
    if (!vals.length) return null;
    if (F.kind === 'dist') { const out = new Float32Array(13); for (const v of vals) for (let k = 0; k < 13; k++) out[k] += v[k] / vals.length; return out; }
    if (F.kind === 'cent' || F.kind === 'ratio') return Math.exp(meanOf(vals.map(Math.log)));
    return meanOf(vals);
  }
  function errors(R, T, match, idxs) {
    const out = {};
    for (const F of FEATS) {
      const pairs = [];
      for (const i of idxs) { const r = F.get(R[i]); if (r == null || (F.kind !== 'dist' && !isFinite(r))) continue; const t = takeValue(T, match[i], F); pairs.push([r, t]); }
      const have = pairs.filter((p) => p[1] != null), cover = pairs.length ? have.length / pairs.length : 0;
      if (have.length < 3) { out[F.key] = { n: have.length, cover, refN: pairs.length }; continue; }
      let signed = null, abs, refAvg = null, takeAvg = null;
      if (F.kind === 'cent') { const e = have.map(([r, t]) => 1200 * Math.log2(t / r)); signed = meanOf(e); abs = meanOf(e.map(Math.abs)); refAvg = Math.exp(meanOf(have.map((p) => Math.log(p[0])))); takeAvg = Math.exp(meanOf(have.map((p) => Math.log(p[1])))); }
      else if (F.kind === 'ratio') { const e = have.map(([r, t]) => Math.log(t / r)); signed = (Math.exp(meanOf(e)) - 1) * 100; abs = meanOf(e.map((x) => Math.abs(Math.exp(x) - 1))) * 100; refAvg = Math.exp(meanOf(have.map((p) => Math.log(p[0])))); takeAvg = Math.exp(meanOf(have.map((p) => Math.log(p[1])))); }
      else if (F.kind === 'diff') { const e = have.map(([r, t]) => t - r); signed = meanOf(e); abs = meanOf(e.map(Math.abs)); refAvg = meanOf(have.map((p) => p[0])); takeAvg = meanOf(have.map((p) => p[1])); }
      else if (F.kind === 'dist') { abs = meanOf(have.map(([r, t]) => { let s = 0; for (let k = 1; k <= 12; k++) s += (r[k] - t[k]) ** 2; return Math.sqrt(s); })); }
      else if (F.kind === 'shape') { const mr = meanOf(have.map((p) => p[0])), mt = meanOf(have.map((p) => p[1])); abs = meanOf(have.map(([r, t]) => Math.abs((t - mt) - (r - mr)))); }
      out[F.key] = { n: have.length, cover, refN: pairs.length, signed, abs, refAvg, takeAvg };
    }
    return out;
  }
  function segments(R) {
    const segs = []; let cur = null, gap = 0, h = C.ref.hopSec;
    R.forEach((f, i) => {
      if (f.f0) { if (!cur) cur = { i0: i, i1: i }; cur.i1 = i; gap = 0; }
      else if (cur) { gap += h; if (gap >= 0.12) { segs.push(cur); cur = null; gap = 0; } }
    });
    if (cur) segs.push(cur);
    return segs.filter((s) => R[s.i1].t - R[s.i0].t >= 0.15);
  }
  function compute() {
    const tk = C.take, R = tk.refFrames, T = tk.frames;
    if (!R.length || !T.length) { C.result = null; return; }
    const match = C.sync === 'dtw' ? alignDTW(R, T, tk) : alignClock(R, T, tk);
    const all = R.map((_, i) => i);
    // timing: how much later (+) the matched take frames are than the playback clock says
    let lag = null;
    if (C.sync === 'dtw') {
      const L = []; R.forEach((r, i) => { if (!r.f0 || !match[i].length) return; const mt = meanOf(match[i].map((j) => T[j].t)); L.push(mt - (tk.T0 + tk.lat + (r.t - tk.off))); });
      if (L.length > 5) lag = meanOf(L) * 1000;
    }
    const segs = segments(R).map((s, k) => {
      const idx = []; for (let i = s.i0; i <= s.i1; i++) idx.push(i);
      const tj = idx.flatMap((i) => match[i]).map((j) => T[j].t);
      return { k: k + 1, a: R[s.i0].t, b: R[s.i1].t, idx, takeA: tj.length ? Math.min(...tj) : null, takeB: tj.length ? Math.max(...tj) : null, err: errors(R, T, match, idx) };
    });
    C.result = { match, overall: errors(R, T, match, all), segs, lag, R, T };
  }
  $('syncDtw').addEventListener('click', () => setSync('dtw'));
  $('syncClock').addEventListener('click', () => setSync('clock'));
  function setSync(s) { C.sync = s; $('syncDtw').classList.toggle('on', s === 'dtw'); $('syncClock').classList.toggle('on', s === 'clock'); if (C.take) { compute(); renderResult(); } }

  // ---------------- rendering of results ----------------
  const sgn = (v, k) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(k);
  function describe(F, e) {
    if (!e || e.abs == null) return { big: '—', sub: e && e.refN ? `比べられた点が少なすぎます（${e.n}）` : 'お手本に値がありません', cls: '' };
    const cov = `比較できた ${Math.round(e.cover * 100)}%`;
    let big, dir = '', cls;
    switch (F.kind) {
      case 'cent': big = sgn(e.signed, 0) + '¢'; dir = Math.abs(e.signed) < 15 ? 'ほぼ同じ' : e.signed > 0 ? '高い' : '低い'; cls = e.abs < 30 ? 'good' : e.abs < 70 ? 'mid' : 'bad'; return { big, dir, sub: `ずれ ${e.abs.toFixed(0)}¢・お手本 ${e.refAvg.toFixed(0)}Hz／自分 ${e.takeAvg.toFixed(0)}Hz・${cov}`, cls };
      case 'ratio': big = sgn(e.signed, 0) + '%'; dir = Math.abs(e.signed) < 5 ? 'ほぼ同じ' : F.key === 'centroid' ? (e.signed > 0 ? '明るい' : '暗い') : F.key === 'F1' ? (e.signed > 0 ? '開きすぎ' : '狭い') : (e.signed > 0 ? '前寄り' : '奥寄り'); cls = e.abs < 8 ? 'good' : e.abs < 18 ? 'mid' : 'bad'; return { big, dir, sub: `ずれ ${e.abs.toFixed(0)}%・お手本 ${e.refAvg.toFixed(0)}Hz／自分 ${e.takeAvg.toFixed(0)}Hz・${cov}`, cls };
      case 'diff': big = sgn(e.signed, F.key === 'jitter' || F.key === 'shimmer' ? 2 : 1) + ' ' + F.unit; dir = Math.abs(e.signed) < ({ tilt: 0.5, hnr: 1, jitter: 0.1, shimmer: 0.2 })[F.key] ? 'ほぼ同じ' : F.key === 'tilt' ? (e.signed > 0 ? '鋭い' : '柔らかい') : F.key === 'hnr' ? (e.signed > 0 ? '澄んでいる' : '息っぽい') : (e.signed > 0 ? '揺れが多い' : '揺れが少ない'); cls = ''; return { big, dir, sub: `ずれ ${e.abs.toFixed(2)}・お手本 ${e.refAvg.toFixed(2)}／自分 ${e.takeAvg.toFixed(2)}・${cov}`, cls };
      case 'dist': big = e.abs.toFixed(1); dir = '小さいほど近い'; cls = e.abs < 12 ? 'good' : e.abs < 22 ? 'mid' : 'bad'; return { big, dir, sub: cov, cls };
      case 'shape': big = e.abs.toFixed(1) + ' dB'; dir = '小さいほど近い'; cls = e.abs < 3 ? 'good' : e.abs < 6 ? 'mid' : 'bad'; return { big, dir, sub: `全体の音量差は除いた形の違い・${cov}`, cls };
    }
  }
  function renderResult() {
    const box = $('cmpCard');
    if (!C.result) { box.hidden = !C.take; if (C.take) $('cmpSummary').innerHTML = '<p class="note">比較できるデータがありません。</p>'; $('cmpSegs').innerHTML = ''; return; }
    box.hidden = false;
    const R = C.result;
    $('cmpLag').textContent = R.lag == null ? (C.sync === 'clock' ? '再生時刻どおりに比較' : '') : `タイミング：お手本より平均 ${sgn(R.lag, 0)} ms（${Math.abs(R.lag) < 40 ? 'ほぼぴったり' : R.lag > 0 ? '遅れ気味' : '早め'}）`;
    $('cmpSummary').innerHTML = FEATS.map((F) => {
      const d = describe(F, R.overall[F.key]);
      return `<div class="cmp-row ${d.cls}"><div class="cmp-name">${F.name}<small>${F.tech}</small></div><div class="cmp-val"><b>${d.big}</b><span>${d.dir || ''}</span></div><div class="cmp-sub">${d.sub}</div></div>`;
    }).join('');
    $('cmpSegs').innerHTML = R.segs.length ? R.segs.map((s) => {
      const e = s.err, f = (k, F) => { const d = describe(F, e[k]); return `<span class="chip ${d.cls}">${F.name} ${d.big}</span>`; };
      const byKey = Object.fromEntries(FEATS.map((F) => [F.key, F]));
      return `<div class="seg"><div class="seg-head"><b>#${s.k}</b><span class="mono">${fmtT(s.a)}〜${fmtT(s.b)}</span><span class="spacer"></span>
        <button class="chip-btn" data-play="ref" data-k="${s.k}">▶ お手本</button><button class="chip-btn" data-play="take" data-k="${s.k}" ${C.take.audio && s.takeA != null ? '' : 'disabled'}>▶ 自分</button></div>
        <div class="seg-chips">${f('f0', byKey.f0)}${f('centroid', byKey.centroid)}${f('F1', byKey.F1)}${f('F2', byKey.F2)}${f('mfcc', byKey.mfcc)}</div></div>`;
    }).join('') : '<p class="note">お手本に有声の区間が見つかりませんでした。</p>';
  }
  $('cmpSegs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-play]'); if (!b || !C.result) return;
    const s = C.result.segs.find((x) => x.k === Number(b.dataset.k)); if (!s) return;
    if (b.dataset.play === 'ref') { playBuffer(C.ref.buffer, s.a - 0.1, s.b - s.a + 0.3); C.playStart = s.a - 0.1; C.playT0 = playCtx().currentTime + 0.05; return; }
    const A = C.take.audio; if (!A || s.takeA == null) return;
    const ctx = playCtx(), buf = ctx.createBuffer(1, A.samples.length, A.sampleRate); buf.copyToChannel(A.samples, 0);
    const from = (s.takeA - 0.1) - A.startFrame / A.sampleRate; C.playStart = null;
    playBuffer(buf, from, s.takeB - s.takeA + 0.3);
  });

  // error chart: reference F0 vs aligned take F0 across the section
  function drawCmp() {
    const c = $('cmpCv'); if (!c || $('cmpCard').hidden) return;
    const r = c.getBoundingClientRect(), d = devicePixelRatio || 1, W = Math.max(1, r.width * d | 0), H = Math.max(1, r.height * d | 0);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; } else if (drawCmp.key === C.result) return;
    drawCmp.key = C.result;
    const g = c.getContext('2d'); g.clearRect(0, 0, W, H); if (!C.result) return;
    const { R, T, match, segs } = C.result, a = R[0].t, b = R[R.length - 1].t;
    const tv = R.map((_, i) => takeValue(T, match[i], FEATS[0]));
    const all = R.map((f) => f.f0).concat(tv).filter(Boolean).map(semi);
    if (!all.length) return;
    const lo = Math.floor(Math.min(...all)) - 2, hi = Math.ceil(Math.max(...all)) + 2, strip = 12 * d;
    const x = (t) => W * (t - a) / Math.max(0.01, b - a), y = (f) => (H - strip - 4 * d) * (1 - (semi(f) - lo) / (hi - lo)) + 2 * d;
    for (const s of segs) { g.fillStyle = s.k % 2 ? 'rgba(163,92,255,.10)' : 'rgba(89,216,255,.07)'; g.fillRect(x(s.a), 0, x(s.b) - x(s.a), H - strip); g.fillStyle = 'rgba(220,210,255,.7)'; g.font = `${9 * d}px "Exo 2"`; g.fillText('#' + s.k, x(s.a) + 2 * d, 10 * d); }
    g.font = `${9 * d}px "Exo 2"`;
    for (let m = Math.ceil(lo / 12) * 12; m <= hi; m += 12) { const yy = y(440 * 2 ** ((m - 69) / 12)); g.fillStyle = 'rgba(140,120,255,.2)'; g.fillRect(0, yy, W, 1); g.fillStyle = 'rgba(157,149,201,.9)'; g.fillText('C' + (m / 12 - 1), W - 20 * d, yy - 2 * d); }
    const line = (vals, col, wdt) => { g.strokeStyle = col; g.lineWidth = wdt * d; g.beginPath(); let pen = false; vals.forEach((v, i) => { if (!v) { pen = false; return; } const X = x(R[i].t), Y = y(v); pen ? g.lineTo(X, Y) : g.moveTo(X, Y); pen = true; }); g.stroke(); };
    line(R.map((f) => f.f0), '#59d8ff', 3); line(tv, '#ff5fd2', 2);
    R.forEach((f, i) => { if (!f.f0 || !tv[i]) return; const e = Math.abs(1200 * Math.log2(tv[i] / f.f0)); g.fillStyle = e < 30 ? '#6ee7a8' : e < 70 ? '#ffd166' : '#ff5f7a'; g.fillRect(x(f.t), H - strip, Math.max(1, W / R.length + 0.5), strip); });
  }

  // ---------------- latency default ----------------
  function defaultLat() {
    const ctx = app.ctx(); if (!ctx) return null;
    const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    const inl = app.stream()?.getAudioTracks()[0]?.getSettings?.().latency || 0;
    return Math.round((out + inl) * 1000);
  }
  $('latMs').addEventListener('input', () => { $('latVal').textContent = $('latMs').value + ' ms'; $('latMs').dataset.touched = '1'; });

  // ---------------- loop ----------------
  function loop() {
    requestAnimationFrame(loop);
    drawOverview(); drawCmp();
    if (!$('latMs').dataset.touched) { const v = defaultLat(); if (v != null && String(v) !== $('latMs').value) { $('latMs').value = Math.min(500, v); $('latVal').textContent = $('latMs').value + ' ms'; } }
    const P = C.practice, ctx = app.ctx();
    if (P && ctx) { const t = ctx.currentTime - P.T0; $('refSel').textContent = t < 0 ? `始まるまで ${(-t).toFixed(1)} 秒` : `練習中 ${fmtT(Math.min(t, P.dur))} / ${fmtT(P.dur)}`; }
  }
  requestAnimationFrame(loop);
  window.MimiCompare = C; // for debugging / tests
})();
