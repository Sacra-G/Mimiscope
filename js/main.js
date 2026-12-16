// メインスレッド：UI と描画だけを担当。解析は analysis-worker.js、取得は capture-worklet.js。
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const HISTORY_SEC = 30;      // 特徴量の履歴（Phase 2 の軌跡用）
  const PITCH_WIN_SEC = 10;    // Pitch Track の表示幅
  const DB_FLOOR = -90, DB_TOP = 0;
  const FMIN = 60, FMAX = 8000;
  const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const SOLFA = ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'];

  const st = {
    running: false, ctx: null, stream: null, node: null, worker: null, sink: null,
    startT: 0, latest: null, pendingCols: [], hist: [], rate: 0, load: 0, peakDb: -Infinity, peakT: 0,
    info: null, timbre: [], lastTxt: '',
  };
  window.MimiState = st; // read-only for scene3d.js / compare.js
  window.MimiApp = {
    start: async () => { if (!st.running) await start(); return st.running; },
    stop: () => stop(),
    running: () => st.running, ctx: () => st.ctx, worker: () => st.worker, stream: () => st.stream, toast,
  };

  // ---------- toasts ----------
  function toast(kind, text, ms) {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    const icon = kind === 'warn' ? 'ic-warn' : kind === 'ok' ? 'ic-check' : 'ic-info';
    el.innerHTML = `<svg class="ic sm"><use href="#${icon}"/></svg><span></span>`;
    el.querySelector('span').textContent = text;
    $('toasts').prepend(el);
    while ($('toasts').children.length > 2) $('toasts').lastChild.remove();
    if (ms) setTimeout(() => el.remove(), ms);
    return el;
  }

  // ---------- start / stop ----------
  async function start() {
    if (!window.isSecureContext) { toast('warn', 'マイクは HTTPS のページでのみ使えます。'); return; }
    if (!navigator.mediaDevices?.getUserMedia) { toast('warn', 'このブラウザはマイク入力に対応していません。'); return; }
    if (!window.AudioWorkletNode) { toast('warn', 'このブラウザは AudioWorklet に対応していません。'); return; }
    setUi('starting');
    try {
      st.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: $('optEC').checked,
          noiseSuppression: $('optNS').checked,
          autoGainControl: $('optAGC').checked,
        },
      });
    } catch (e) {
      setUi('idle');
      toast('warn', e && e.name === 'NotAllowedError' ? 'マイクへのアクセスを許可してください' : 'マイクを開けませんでした：' + (e?.message || e));
      return;
    }
    try {
      const ctx = st.ctx = new AudioContext({ latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule('js/capture-worklet.js');
      const src = ctx.createMediaStreamSource(st.stream);
      const node = st.node = new AudioWorkletNode(ctx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const sink = st.sink = ctx.createGain(); sink.gain.value = 0; // keep the graph pulled, never audible
      const worker = st.worker = new Worker('js/analysis-worker.js');
      const ch = new MessageChannel();
      worker.onmessage = onWorker;
      worker.onerror = (e) => toast('warn', '解析処理でエラー：' + e.message);
      worker.postMessage({ type: 'init', sampleRate: ctx.sampleRate, port: ch.port2 }, [ch.port2]);
      node.port.postMessage({ port: ch.port1 }, [ch.port1]);
      src.connect(node); node.connect(sink); sink.connect(ctx.destination);
      if (ctx.state === 'suspended') await ctx.resume();
      st.running = true; st.startT = performance.now(); st.hist = []; st.pendingCols = []; st.latest = null; st.timbre = []; st.lastTxt = '';
      $('srInfo').textContent = (ctx.sampleRate / 1000).toFixed(1) + ' kHz';
      clearCanvas($('sgCv'));
      setUi('on');
    } catch (e) {
      await stop();
      toast('warn', '音声処理を開始できませんでした：' + (e?.message || e));
    }
  }

  async function stop() {
    if (window.MimiHooks?.beforeStop) { try { await window.MimiHooks.beforeStop(); } catch (_) {} }
    st.running = false;
    try { st.node?.port.postMessage({ stop: true }); } catch (_) {}
    st.stream?.getTracks().forEach((t) => t.stop());
    st.worker?.terminate();
    st.ctx?.close();
    Object.assign(st, { stream: null, node: null, worker: null, ctx: null, sink: null });
    setUi('idle');
  }

  function setUi(mode) {
    for (const b of document.querySelectorAll('[data-rec]')) {
      b.classList.toggle('on', mode === 'on');
      b.setAttribute('aria-pressed', mode === 'on');
      b.querySelector('[data-rec-icon]').setAttribute('href', mode === 'on' ? '#ic-stop' : '#ic-mic');
      b.querySelector('[data-rec-label]').textContent = mode === 'on' ? '00:00' : mode === 'starting' ? '…' : 'REC';
    }
    $('liveDot').classList.toggle('on', mode === 'on');
    if (mode === 'idle') { $('rateVal').textContent = '—'; $('loadVal').textContent = '—'; }
  }

  let busy = false;
  for (const b of document.querySelectorAll('[data-rec]')) b.addEventListener('click', async () => {
    if (busy) return; busy = true;
    try { st.running ? await stop() : await start(); } finally { busy = false; }
  });
  for (const id of ['optNS', 'optEC', 'optAGC']) {
    $(id).addEventListener('change', async () => {
      if (st.running) { await stop(); await start(); toast('info', '入力設定を変えて再開しました', 2500); }
    });
  }

  // ---------- worker messages ----------
  function onWorker(e) {
    const m = e.data;
    if (m.type === 'ready') { st.info = m; renderDefs(m); return; }
    if (m.type === 'perf') { st.rate = m.rate; st.load = m.load; return; }
    if (m.type === 'takeAudio') { window.MimiHooks?.onTakeAudio?.(m); return; }
    if (m.type !== 'frame') return;
    window.MimiHooks?.onFrame?.(m);
    st.latest = m;
    st.pendingCols.push({ spec: m.spec, F: m.formants });
    st.timbre.push({ t: m.t, mfcc: m.mfcc, F: m.formants });
    while (st.timbre.length && st.timbre[0].t < m.t - 2) st.timbre.shift();
    if (st.pendingCols.length > 400) st.pendingCols.splice(0, st.pendingCols.length - 400);
    st.hist.push({ t: m.t, f0: m.f0, rmsDb: m.rmsDb, fixed: m.octaveFixed, centroid: m.centroid, ap: m.voiced ? m.aperiodicity : null });
    const cut = m.t - HISTORY_SEC;
    let k = 0; while (k < st.hist.length && st.hist[k].t < cut) k++;
    if (k) st.hist.splice(0, k);
  }

  // ---------- helpers ----------
  function fitC(c) {
    const r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
    const w = Math.max(1, (r.width * d) | 0), h = Math.max(1, (r.height * d) | 0);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
    return false;
  }
  function clearCanvas(c) { fitC(c); const g = c.getContext('2d'); g.fillStyle = '#0a0822'; g.fillRect(0, 0, c.width, c.height); }
  const yLog = (f, H, lo, hi) => H * (1 - Math.log(f / lo) / Math.log(hi / lo));
  const fLog = (y, H, lo, hi) => lo * Math.pow(hi / lo, 1 - y / H);
  const midiOf = (f) => 69 + 12 * Math.log2(f / 440);
  const noteName = (m) => NOTE[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);

  // Colour map (neon purple), built like the LUT in the 歌声まね練習 tool
  const LUT = [];
  {
    const stops = [[10, 8, 34], [40, 20, 110], [110, 40, 200], [200, 60, 220], [255, 95, 210], [255, 190, 240], [255, 255, 255]];
    for (let i = 0; i < 256; i++) {
      const x = i / 255 * (stops.length - 1), k = Math.min(stops.length - 2, x | 0), f = x - k;
      LUT.push(stops[k].map((c, j) => (c + (stops[k + 1][j] - c) * f) | 0));
    }
  }
  const FCOL = [[255, 255, 255], [255, 179, 95], [89, 216, 255], [157, 255, 138]];
  const lutIdx = (db) => Math.max(0, Math.min(255, ((db - DB_FLOOR) / (DB_TOP - DB_FLOOR) * 255) | 0));

  // ---------- draw: spectrum bars ----------
  const BARS = 56;
  const barSmooth = new Float32Array(BARS).fill(DB_FLOOR);
  function drawBars() {
    const c = $('specBars'); fitC(c);
    const g = c.getContext('2d'), W = c.width, H = c.height, d = devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    // grid
    g.strokeStyle = 'rgba(140,120,255,.12)'; g.lineWidth = 1;
    for (const db of [-20, -40, -60, -80]) { const y = H * (db - DB_TOP) / (DB_FLOOR - DB_TOP); g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    g.fillStyle = 'rgba(157,149,201,.7)'; g.font = `${9 * d}px "Exo 2"`;
    for (const db of [-20, -40, -60]) g.fillText(db + 'dB', 4 * d, H * (db - DB_TOP) / (DB_FLOOR - DB_TOP) - 3 * d);
    const m = st.latest;
    const gap = 2 * d, bw = (W - gap * (BARS - 1)) / BARS;
    const grad = g.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#ff4fd8'); grad.addColorStop(.5, '#9b5cff'); grad.addColorStop(1, '#4fb8ff');
    for (let i = 0; i < BARS; i++) {
      let v = DB_FLOOR;
      if (m && st.running) {
        const f0 = FMIN * Math.pow(FMAX / FMIN, i / BARS), f1 = FMIN * Math.pow(FMAX / FMIN, (i + 1) / BARS);
        const b0 = Math.max(1, Math.floor(f0 / m.binHz)), b1 = Math.min(m.spec.length - 1, Math.max(b0, Math.ceil(f1 / m.binHz)));
        for (let b = b0; b <= b1; b++) if (m.spec[b] > v) v = m.spec[b];
      }
      // visual smoothing only (decay); numbers shown elsewhere are raw
      barSmooth[i] = v > barSmooth[i] ? v : barSmooth[i] - 1.2;
      const h = Math.max(2 * d, H * (barSmooth[i] - DB_FLOOR) / (DB_TOP - DB_FLOOR));
      g.fillStyle = grad; g.shadowColor = 'rgba(200,90,255,.7)'; g.shadowBlur = 8 * d;
      g.fillRect(i * (bw + gap), H - h, bw, h);
    }
    g.shadowBlur = 0;
    // F0 marker
    if (m && m.f0 && st.running) {
      const x = W * Math.log(m.f0 / FMIN) / Math.log(FMAX / FMIN);
      g.strokeStyle = '#59d8ff'; g.lineWidth = 1.5 * d; g.setLineDash([4 * d, 4 * d]);
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); g.setLineDash([]);
      g.fillStyle = '#59d8ff'; g.font = `bold ${10 * d}px "Exo 2"`; g.fillText('F0', x + 4 * d, 12 * d);
    }
  }

  // ---------- draw: pitch track ----------
  const P_LO = 65, P_HI = 1050;
  function drawPitch() {
    const c = $('pitchCv'); fitC(c);
    const g = c.getContext('2d'), W = c.width, H = c.height, d = devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    g.font = `${9.5 * d}px "Exo 2"`;
    for (let midi = 36; midi <= 84; midi += 12) {
      const y = yLog(440 * 2 ** ((midi - 69) / 12), H, P_LO, P_HI);
      g.fillStyle = 'rgba(140,120,255,.18)'; g.fillRect(0, y, W, 1);
      g.fillStyle = 'rgba(157,149,201,.85)'; g.fillText(noteName(midi), 4 * d, y - 3 * d);
    }
    for (let midi = 36; midi <= 84; midi++) {
      if ([1, 3, 6, 8, 10].includes(midi % 12) || midi % 12 === 0) continue;
      const y = yLog(440 * 2 ** ((midi - 69) / 12), H, P_LO, P_HI);
      g.fillStyle = 'rgba(140,120,255,.06)'; g.fillRect(28 * d, y, W, 1);
    }
    const h = st.hist; if (!h.length) return;
    const rv = st.refView, ahead = rv && rv.live ? 2 : 0;
    const tEnd = h[h.length - 1].t, t0 = tEnd - PITCH_WIN_SEC + ahead;
    const xOf = (t) => W * (t - t0) / PITCH_WIN_SEC;
    if (rv) { // reference (お手本) on the mic timeline, incl. 2 s ahead while practising
      g.lineWidth = 3 * d; g.strokeStyle = 'rgba(89,216,255,.75)'; g.beginPath(); let pen = false, pt = null;
      for (const r of rv.frames) {
        const mt = rv.toMic(r.t); if (mt < t0 || mt > t0 + PITCH_WIN_SEC) { pen = false; continue; }
        if (!r.f0 || (pt !== null && r.t - pt > 0.05)) pen = false;
        if (r.f0) { const x = xOf(mt), y = yLog(r.f0, H, P_LO, P_HI); pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
        pt = r.t;
      }
      g.stroke();
      if (ahead) { const x = xOf(tEnd); g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(x, 0, 1, H); }
    }
    // loudness ribbon at bottom
    g.fillStyle = 'rgba(79,139,255,.16)';
    for (const p of h) { if (p.t < t0) continue; const a = Math.max(0, (p.rmsDb + 70) / 70); g.fillRect(xOf(p.t), H - a * 18 * d, 2 * d, a * 18 * d); }
    // F0 line (breaks where unvoiced; no interpolation across gaps)
    g.lineWidth = 2.4 * d; g.lineJoin = 'round'; g.strokeStyle = '#ff5fd2'; g.shadowColor = '#ff5fd2'; g.shadowBlur = 10 * d;
    g.beginPath(); let pen = false, prev = null;
    for (const p of h) {
      if (p.t < t0) continue;
      if (!p.f0 || (prev && p.t - prev.t > 0.05)) { pen = false; }
      if (p.f0) { const x = xOf(p.t), y = yLog(p.f0, H, P_LO, P_HI); if (pen) g.lineTo(x, y); else g.moveTo(x, y); pen = true; }
      prev = p;
    }
    g.stroke(); g.shadowBlur = 0;
    // octave-corrected frames
    g.fillStyle = '#ffe08a';
    for (const p of h) if (p.t >= t0 && p.fixed && p.f0) g.fillRect(xOf(p.t) - d, yLog(p.f0, H, P_LO, P_HI) - d, 2 * d, 2 * d);
  }

  // ---------- draw: spectrogram (scrolls by analysis frames, not by display frames) ----------
  let sgCol = null;
  function drawSpectrogram() {
    const c = $('sgCv');
    const g = c.getContext('2d');
    if (fitC(c)) clearCanvas(c);
    const W = c.width, H = c.height, d = devicePixelRatio || 1;
    const cols = st.pendingCols; st.pendingCols = [];
    const m = st.latest;
    if (cols.length && m) {
      const step = Math.max(1, Math.round(1.5 * d));
      const n = Math.min(cols.length, Math.floor(W / step));
      const use = cols.slice(cols.length - n);
      g.drawImage(c, -step * n, 0);
      if (!sgCol || sgCol.width !== step || sgCol.height !== H) sgCol = g.createImageData(step, H);
      for (let k = 0; k < n; k++) {
        const spec = use[k].spec, Fm = use[k].F;
        for (let y = 0; y < H; y++) {
          const fb = fLog(y, H, FMIN, FMAX) / m.binHz, i0 = Math.min(spec.length - 2, fb | 0), fr = fb - i0;
          const v = spec[i0] * (1 - fr) + spec[i0 + 1] * fr, col = LUT[lutIdx(v)];
          for (let x = 0; x < step; x++) { const o = (y * step + x) * 4; sgCol.data[o] = col[0]; sgCol.data[o + 1] = col[1]; sgCol.data[o + 2] = col[2]; sgCol.data[o + 3] = 255; }
        }
        if (Fm) for (let j = 0; j < 4; j++) if (Fm[j]) {
          const y = Math.round(yLog(Fm[j], H, FMIN, FMAX)), c = FCOL[j];
          for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= H) continue; for (let x = 0; x < step; x++) { const o = (yy * step + x) * 4; sgCol.data[o] = c[0]; sgCol.data[o + 1] = c[1]; sgCol.data[o + 2] = c[2]; } }
        }
        g.putImageData(sgCol, W - step * (n - k), 0);
      }
    }
    // labels drawn on a separate overlay pass each time (cheap)
    const ov = ensureOverlay(c);
    if (ov.dirty || ov.w !== W || ov.h !== H) {
      const og = ov.cv.getContext('2d'); ov.cv.width = W; ov.cv.height = H; og.clearRect(0, 0, W, H);
      og.font = `${9.5 * d}px "Exo 2"`;
      for (const [f, t] of [[100, '100'], [250, '250'], [500, '500'], [1000, '1k'], [2000, '2k'], [4000, '4k']]) {
        const y = yLog(f, H, FMIN, FMAX); og.fillStyle = 'rgba(255,255,255,.14)'; og.fillRect(0, y, W, 1);
        og.fillStyle = 'rgba(220,210,255,.85)'; og.fillText(t + 'Hz', 4 * d, y - 3 * d);
      }
      ov.w = W; ov.h = H; ov.dirty = false;
    }
  }
  function ensureOverlay(c) {
    if (c._ov) return c._ov;
    const o = document.createElement('canvas');
    Object.assign(o.style, { position: 'absolute', pointerEvents: 'none' });
    c.parentElement.style.position = 'relative';
    c.parentElement.appendChild(o);
    const place = () => { Object.assign(o.style, { left: c.offsetLeft + 'px', top: c.offsetTop + 'px', width: c.offsetWidth + 'px', height: c.offsetHeight + 'px' }); };
    place(); addEventListener('resize', () => { place(); c._ov.dirty = true; });
    c._ov = { cv: o, dirty: true, w: 0, h: 0 };
    return c._ov;
  }

  // ---------- numbers (throttled) ----------
  let lastNum = 0;
  function updateNumbers(now) {
    if (now - lastNum < 90) return; lastNum = now;
    const m = st.latest;
    if (!st.running || !m) {
      $('f0Val').textContent = '—'; $('noteVal').textContent = '—'; $('centVal').textContent = ''; $('apVal').textContent = 'aperiodicity —';
      $('rmsVal').textContent = '—'; $('rmsBar').style.width = '0'; $('rmsPeak').style.left = '0';
      $('cenVal').textContent = '—';
      for (const id of ['F1', 'F2', 'F3', 'F4', 'tiltVal', 'hnrVal', 'jitVal', 'shiVal']) $(id).textContent = '—';
      return;
    }
    if (m.f0) {
      const mid = midiOf(m.f0), n = Math.round(mid), cents = Math.round((mid - n) * 100);
      $('f0Val').textContent = m.f0.toFixed(1);
      $('noteVal').textContent = `${noteName(n)}（${SOLFA[((n % 12) + 12) % 12]}）`;
      $('centVal').textContent = (cents >= 0 ? '+' : '') + cents + '¢' + (m.octaveFixed ? ' ・oct補正' : '');
    } else {
      $('f0Val').textContent = '—'; $('noteVal').textContent = '無声／検出なし'; $('centVal').textContent = '';
    }
    $('apVal').textContent = 'aperiodicity ' + (m.aperiodicity != null ? m.aperiodicity.toFixed(2) : '—');
    const db = m.rmsDb;
    $('rmsVal').textContent = isFinite(db) ? db.toFixed(1) : '−∞';
    const pct = (v) => Math.max(0, Math.min(100, (v + 80) / 80 * 100));
    $('rmsBar').style.width = pct(db) + '%';
    if (db > st.peakDb || now - st.peakT > 1500) { st.peakDb = db; st.peakT = now; }
    $('rmsPeak').style.left = pct(st.peakDb) + '%';
    $('cenVal').textContent = m.centroid ? (m.centroid >= 1000 ? (m.centroid / 1000).toFixed(2) + 'k' : m.centroid.toFixed(0)) : '—';
    for (let j = 0; j < 4; j++) $('F' + (j + 1)).textContent = m.formants && m.formants[j] ? m.formants[j].toFixed(0) : '—';
    const fx = (v, k) => (v == null || !isFinite(v) ? '—' : v.toFixed(k));
    $('tiltVal').textContent = fx(m.tilt, 1); $('hnrVal').textContent = fx(m.hnr, 1);
    $('jitVal').textContent = fx(m.jitter, 2); $('shiVal').textContent = fx(m.shimmer, 2);
    $('rateVal').textContent = st.rate ? st.rate.toFixed(0) : '—';
    $('loadVal').textContent = st.load ? (st.load * 100).toFixed(1) : '—';
  }

  // ---------- draw: timbre (Phase 3) ----------
  const V_F1 = [200, 1100], V_F2 = [500, 3200];
  function drawVowel() {
    const c = $('vowelCv'); fitC(c);
    const g = c.getContext('2d'), W = c.width, H = c.height, d = devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    const L = 30 * d, B = 16 * d, PW = W - L - 6 * d, PH = H - B - 6 * d;
    const xOf = (f2) => L + PW * Math.log(f2 / V_F2[0]) / Math.log(V_F2[1] / V_F2[0]);
    const yOf = (f1) => 6 * d + PH * Math.log(f1 / V_F1[0]) / Math.log(V_F1[1] / V_F1[0]);
    g.font = `${9 * d}px "Exo 2"`; g.fillStyle = 'rgba(157,149,201,.85)';
    for (const f of [300, 500, 800]) { const y = yOf(f); g.fillStyle = 'rgba(140,120,255,.15)'; g.fillRect(L, y, PW, 1); g.fillStyle = 'rgba(157,149,201,.85)'; g.fillText(f, 2 * d, y + 3 * d); }
    for (const f of [700, 1000, 1500, 2000, 3000]) { const x = xOf(f); g.fillStyle = 'rgba(140,120,255,.15)'; g.fillRect(x, 6 * d, 1, PH); g.fillStyle = 'rgba(157,149,201,.85)'; g.fillText(f >= 1000 ? f / 1000 + 'k' : f, x - 8 * d, H - 3 * d); }
    const tr = st.timbre, n = tr.length; if (!n) return;
    const tEnd = tr[n - 1].t;
    for (const p of tr) {
      if (!p.F || !p.F[0] || !p.F[1]) continue;
      const x = xOf(p.F[1]), y = yOf(p.F[0]);
      if (x < L || x > L + PW || y < 0 || y > 6 * d + PH) continue;
      const a = Math.max(0.08, 1 - (tEnd - p.t) / 2);
      g.fillStyle = `rgba(255,95,210,${a * 0.8})`; g.beginPath(); g.arc(x, y, 2.2 * d, 0, 7); g.fill();
    }
    const rv = st.refView;
    if (rv && rv.refAt) {
      const r = rv.refAt(tEnd);
      if (r && r.F && r.F[0] && r.F[1]) {
        const x = xOf(r.F[1]), y = yOf(r.F[0]);
        g.strokeStyle = '#59d8ff'; g.lineWidth = 2.5 * d; g.beginPath(); g.arc(x, y, 7 * d, 0, 7); g.stroke();
      }
    }
    const last = tr[n - 1];
    if (last.F && last.F[0] && last.F[1]) {
      const x = xOf(last.F[1]), y = yOf(last.F[0]);
      g.fillStyle = '#fff'; g.shadowColor = '#ff5fd2'; g.shadowBlur = 12 * d; g.beginPath(); g.arc(x, y, 4.5 * d, 0, 7); g.fill(); g.shadowBlur = 0;
    }
  }
  function drawMfcc() {
    const c = $('mfccCv'); fitC(c);
    const g = c.getContext('2d'), W = c.width, H = c.height, d = devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    const RANGE = 30, mid = H / 2, K = 12, bw = W / K;
    g.fillStyle = 'rgba(140,120,255,.25)'; g.fillRect(0, mid, W, 1);
    g.font = `${9 * d}px "Exo 2"`; g.fillStyle = 'rgba(157,149,201,.8)'; g.fillText('+' + RANGE, 2 * d, 10 * d); g.fillText('−' + RANGE, 2 * d, H - 3 * d);
    const tr = st.timbre; if (!tr.length) return;
    const last = tr[tr.length - 1].mfcc;
    const avg = new Float32Array(13); let n = 0;
    for (const p of tr) if (p.mfcc && p.t >= tr[tr.length - 1].t - 1) { for (let k = 0; k < 13; k++) avg[k] += p.mfcc[k]; n++; }
    const yv = (v) => mid - Math.max(-1, Math.min(1, v / RANGE)) * (mid - 2 * d);
    if (last) for (let k = 1; k <= K; k++) {
      const x = (k - 1) * bw + bw * 0.18, y = yv(last[k]);
      const grad = g.createLinearGradient(0, mid, 0, y); grad.addColorStop(0, '#6a4cff'); grad.addColorStop(1, '#ff5fd2');
      g.fillStyle = grad; g.fillRect(x, Math.min(mid, y), bw * 0.64, Math.abs(y - mid));
    }
    if (n) { g.strokeStyle = '#59d8ff'; g.lineWidth = 1.5 * d; g.beginPath(); for (let k = 1; k <= K; k++) { const x = (k - 0.5) * bw, y = yv(avg[k] / n); k === 1 ? g.moveTo(x, y) : g.lineTo(x, y); } g.stroke(); }
    g.fillStyle = 'rgba(157,149,201,.7)'; for (let k = 1; k <= K; k += 1) g.fillText(k, (k - 0.5) * bw - 3 * d, mid + 11 * d);
  }

  // ---------- render loop ----------
  let fpsN = 0, fpsT = performance.now();
  function loop(now) {
    requestAnimationFrame(loop);
    fpsN++;
    if (now - fpsT > 1000) { $('fpsVal').textContent = Math.round(fpsN * 1000 / (now - fpsT)); fpsN = 0; fpsT = now; }
    drawBars();
    drawPitch();
    drawSpectrogram();
    drawVowel();
    drawMfcc();
    updateNumbers(now);
    if (st.running) {
      const s = Math.floor((now - st.startT) / 1000);
      const txt = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      if (txt !== st.lastTxt) { st.lastTxt = txt; for (const el of document.querySelectorAll('[data-rec-label]')) el.textContent = txt; }
    }
  }

  // ---------- definitions panel ----------
  function renderDefs(m) {
    const C = m.consts, I = m.info;
    const rows = [
      ['RMS（dBFS）', '声の大きさ', `直近 ${C.RMS_SEC * 1000}ms（${I.rmsLen} サンプル）の矩形窓での二乗平均平方根を 20·log10 したもの。フルスケールの正弦波が −3.0 dBFS。`],
      ['F0（Hz）', '声の高さ', `YIN。窓 ${C.YIN_WIN_SEC * 1000}ms、探索 ${C.F0_MIN}〜${C.F0_MAX}Hz、閾値 ${C.YIN_THRESHOLD}、放物線補間。閾値を下回らない、または RMS が ${C.RMS_GATE_DB}dBFS 未満なら「検出なし」とし、値を補わない。`],
      ['aperiodicity（0〜1）', '声のかすれ具合（周期の乱れ）', 'YIN の累積平均正規化差分 d′(τ) の値。小さいほど周期的（はっきりした声）。'],
      ['オクターブ補正', '1オクターブの読み違いを直す処理', '直近 7 フレームの生 F0 の中央値に対して 1.8 倍超なら ÷2、0.56 倍未満なら ×2。補正したフレームは Pitch Track に黄色の点で表示。'],
      ['スペクトル（dB）', 'どの高さの音がどれだけ含まれるか', `${I.N} 点 Hann 窓 FFT（分解能 ${I.binHz.toFixed(2)}Hz）。10·log10|X|² − 20·log10(N/4)。振幅 A の正弦波のピークが 20·log10(A) dB になる正規化。${C.SPEC_MAX_HZ}Hz まで。`],
      ['スペクトル重心（Hz）', '声の明るさ', `同じ FFT のパワー |X|² で重み付けした周波数の平均 Σf·P/ΣP。${C.CENTROID_MIN_HZ ?? 50}〜${C.SPEC_MAX_HZ}Hz の範囲で計算。RMS がゲート未満なら「なし」。高いほど明るい・鋭い声、低いほどこもった声。`],
      ['3D の座標（Phase 2）', '3Dの位置の決め方', 'Z＝時間（今＝0、1秒＝0.6単位で奥へ、30秒保持）。Y＝F0（MIDI番号で線形＝周波数の対数、C4＝0、1オクターブ＝4単位、C2〜C6）。X＝スペクトル重心（log2(Hz/1000)×3、1kHz＝0、125Hz〜8kHz、範囲外は端に寄せる）。スケールは固定で、参照音声にも同じものを使う。'],
      ['3D の色と透明度', '3Dの色と薄さの決め方', '色＝RMS（−60〜−6 dBFS を青→紫→ピンク→白に線形対応、範囲外は端の色）。透明度＝aperiodicity（0〜0.15 を不透明〜25% に線形対応）。F0 か重心のどちらかが無いフレームは描かず、前後 50ms 以上離れた点は線でつながない。'],
      ['MFCC（c1〜c12、単位なし）', '声色の指紋', `直近 ${(C.MFCC_WIN_SEC ?? 0.025) * 1000}ms、プリエンファシス 0.97、Hamming 窓、${I.mfccN ?? 2048} 点 FFT のパワー → ${C.MEL_BANDS ?? 26} 本のメルフィルタ（0〜8kHz）→ 自然対数 → 直交 DCT-II。c0（全体の大きさ）は表示しない。棒＝今、線＝直近1秒の平均。グラフは ±30 で切る。`],
      ['F1〜F4（Hz）', '口の形・のどの響き（母音の決め手）', `LPC。約 ${Math.round(I.lpcFs ?? 11025)}Hz に間引き → 30ms Hamming 窓 → プリエンファシス → 自己相関法・Levinson-Durbin（次数 ${C.LPC_ORDER ?? 10}）→ 多項式の根。90Hz 超・帯域幅 400Hz 未満の根を低い順に F1〜F4。見つからない番号は「—」。有声のときだけ。スペクトログラム上の色付きの点（白 F1、橙 F2、水色 F3、緑 F4）も同じ値。`],
      ['Spectral Tilt（dB/oct）', '高い倍音の弱まり方（柔らかさ・鋭さ）', '倍音（h·F0 ± 3% の最大 dB、5kHz まで、3 本以上）の強さを log2(周波数) に対して直線回帰した傾き。マイナスが大きいほど高い倍音が弱い（柔らかい声）。'],
      ['HNR（dB）', '声の澄み具合（息・雑音の少なさ）', '自己相関法（簡易版）。F0 の周期の前後 ±1 サンプルで、直近 3 周期ぶんの正規化相関 r の最大値を取り 10·log10(r/(1−r))。r は 0.9999 で頭打ち（最大 40dB）。高いほど雑音・息が少ない。'],
      ['Jitter / Shimmer（%）', '声の揺れ（高さの揺れ／大きさの揺れ）', '直近 0.4 秒がすべて有声のとき、波形の正のピークを 1 周期ずつ追跡。Jitter＝隣り合う周期の差の平均÷周期の平均×100、Shimmer＝隣り合うピーク振幅の差の平均÷振幅の平均×100（local）。10 周期以上必要。約 4 フレームごとに再計算。Praat の値と完全には一致しない簡易版だが、参照音声とマイクには同じ方法を使う。'],
      ['お手本の解析（Phase 4）', 'お手本と同じ計算になっているか', '読み込んだ音声・動画の音を 48kHz・モノラルにして、マイクとまったく同じ解析コード（dsp.js）を別の Worker でかける。数値の単位とスケールはマイクと同じなので、3D・ピッチ・F1-F2 図に同じ物差しで重ねられる。伴奏が入っていると値が乱れるので、声だけの音源（アカペラ）がよい。'],
      ['時間合わせ：再生時刻', 'お手本を流した時刻どおりに比べる', 'お手本の再生とマイクの録音は同じ AudioContext の時計で動く。お手本の時刻 t は、マイクの時刻＝再生開始時刻＋遅れ補正＋(t−区間の始め) に対応させる。遅れ補正の初期値は出力・入力の遅延の合計（ブラウザが報告する値）。'],
      ['時間合わせ：DTW', '歌い出しや伸ばしのずれを吸収して比べる', '動的時間伸縮（DTW）。上の対応を中心に ±1.7 秒の範囲で、フレームどうしの距離の合計が最小になる対応を探す。距離＝声の高さの差（半音、最大12）÷3 ＋ 有声/無声の食い違い 1.5 ＋ MFCC c1〜c12 のユークリッド距離 ÷15。'],
      ['誤差の出し方', 'お手本と比べてどれだけ違うか', '対応した 2 つのフレームの両方に値があるときだけ比べる（片方でも欠けていれば数えない）。声の高さはセント（100¢＝半音）、明るさ・F1・F2 は比率（%）、Tilt・HNR は差（dB/oct・dB）、Jitter・Shimmer は差（ポイント）、声色は MFCC の距離、大きさは区間平均を引いた強弱の形の差（dB）。「差」は平均（向きあり）、「ずれ」は差の絶対値の平均。'],
      ['区間ごとの比較', 'フレーズごとの採点', 'お手本の有声部分を区間に分ける（0.12 秒未満の途切れはつなぎ、0.15 秒未満の区間は捨てる）。区間ごとに同じ誤差を出し、お手本と自分の該当部分をそれぞれ再生できる。'],
      ['解析頻度と描画', '計算と表示の回数', `解析は ${I.N === 4096 ? 512 : '—'} サンプルごと（${I.sr} Hz なら約 ${(I.sr / 512).toFixed(0)} 回/秒）に Worker で計算。描画は画面のフレームごと（requestAnimationFrame）で、両者は独立。スペクトルの棒の減衰は見た目だけの処理で、数値には使っていない。`],
    ];
    $('defList').innerHTML = rows.map(([k, p, v]) => `<dt>${k}<span class="plain">＝${p}</span></dt><dd>${v}</dd>`).join('');
  }
  renderDefs({
    consts: { CENTROID_MIN_HZ: 50, RMS_SEC: 0.04, YIN_WIN_SEC: 0.025, F0_MIN: 70, F0_MAX: 1000, YIN_THRESHOLD: 0.15, RMS_GATE_DB: -55, SPEC_MAX_HZ: 8000 },
    info: { rmsLen: 1920, N: 4096, binHz: 48000 / 4096, sr: 48000 },
  });

  clearCanvas($('sgCv'));
  requestAnimationFrame(loop);
  document.addEventListener('visibilitychange', () => { if (document.hidden) st.pendingCols = []; });
})();
