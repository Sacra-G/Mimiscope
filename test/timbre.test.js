// Phase 3 の特徴量を、答えが分かっている合成音で確かめる。 node test/timbre.test.js
const D = require('../js/dsp.js');
const sr = 48000;
function run(sig, sr) { const A = D.createAnalyzer(sr); const out = []; for (let o = 0; o + 512 <= sig.length; o += 512) { A.push(sig.subarray(o, o + 512)); const f = A.frame(); if (f) out.push(f); } return out; }
const med = (v) => { v = v.filter((x) => x != null && isFinite(x)).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : null; };
let gs = 1; const rnd = () => { gs = (gs * 16807) % 2147483647; return gs / 2147483647; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

// 1) formants: impulse train → 4 resonators
{
  const F = [[700, 90], [1220, 110], [2600, 160], [3400, 200]], n = sr * 1.5, x = new Float64Array(n);
  for (let i = 0; i < n; i += Math.round(sr / 120)) x[i] = 1;
  let y = x;
  for (const [f, bw] of F) {
    const r = Math.exp(-Math.PI * bw / sr), c = 2 * r * Math.cos(2 * Math.PI * f / sr), z = new Float64Array(n);
    for (let i = 0; i < n; i++) z[i] = y[i] + c * (z[i - 1] || 0) - r * r * (z[i - 2] || 0);
    y = z;
  }
  let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); const s = Float32Array.from(y, (v) => 0.5 * v / mx);
  const fr = run(s, sr).slice(20);
  console.log('formants expect 700/1220/2600/3400 ->', [0, 1, 2, 3].map((k) => med(fr.map((f) => f.formants && f.formants[k]))?.toFixed(0)).join('/'));
}
// harmonic helper with per-cycle period/amp perturbation
function cycles(f0, sec, jit, shim, tiltPow = 1, nH = 15) {
  const out = []; let t = 0;
  while (out.length < sec * sr) {
    const T = sr / f0 * (1 + jit * gauss()), A = 0.4 * (1 + shim * gauss()), L = Math.round(T);
    for (let i = 0; i < L; i++) { let v = 0; for (let h = 1; h <= nH; h++) v += Math.sin(2 * Math.PI * h * i / L) / h ** tiltPow; out.push(A * v * 0.5); }
  }
  return Float32Array.from(out);
}
// 2) jitter / shimmer
for (const [j, sh] of [[0, 0], [0.01, 0.03]]) {
  const fr = run(cycles(150, 2, j, sh), sr).slice(60);
  const exJ = j * 100 * 2 / Math.sqrt(Math.PI), exS = sh * 100 * 2 / Math.sqrt(Math.PI);
  console.log(`jitter expect≈${exJ.toFixed(2)}% ->`, med(fr.map((f) => f.jitter))?.toFixed(2), ` shimmer expect≈${exS.toFixed(2)}% ->`, med(fr.map((f) => f.shimmer))?.toFixed(2));
}
// 3) tilt
for (const p of [1, 2]) {
  const fr = run(cycles(200, 1, 0, 0, p, 24), sr).slice(20);
  console.log(`tilt expect ${(-6.02 * p).toFixed(1)} dB/oct ->`, med(fr.map((f) => f.tilt))?.toFixed(1));
}
// 4) HNR: harmonic + white noise at known energy ratio
for (const snr of [30, 15, 5]) {
  const c = cycles(180, 1.2, 0, 0); let e = 0; for (const v of c) e += v * v; e /= c.length;
  const sd = Math.sqrt(e / 10 ** (snr / 10)), s = c.map((v) => v + sd * gauss());
  const fr = run(s, sr).slice(20);
  console.log(`HNR expect≈${snr} dB ->`, med(fr.map((f) => f.hnr))?.toFixed(1));
}
// 5) MFCC sanity + speed
{
  const s = cycles(200, 1, 0, 0); const A = D.createAnalyzer(sr); let f, t = 0, n = 0;
  for (let o = 0; o + 512 <= s.length; o += 512) { A.push(s.subarray(o, o + 512)); const t0 = Date.now(); f = A.frame(); if (f) { t += Date.now() - t0; n++; } }
  console.log('mfcc', f.mfcc.length, Array.from(f.mfcc).slice(0, 5).map((v) => v.toFixed(2)).join(' '), ' ms/frame', (t / n).toFixed(2));
  const B = D.createAnalyzer(sr); let g; for (let k = 0; k < 12; k++) { B.push(new Float32Array(512)); g = B.frame(); }
  console.log('silence ->', JSON.stringify({ mfcc: g.mfcc, F: g.formants, tilt: g.tilt, hnr: g.hnr, jitter: g.jitter }));
}
