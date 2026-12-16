// Phase 2：特徴量の軌跡を Three.js で 3D 表示する。
// 描画は独自の requestAnimationFrame で回し、解析（Worker）とは独立。
// データは main.js が持つ履歴 window.MimiState.hist を読むだけ（書き換えない）。
import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js';

// ---------- 特徴量 → 3D 座標・色の写像（固定スケール。参照音声にも同じものを使う） ----------
export const MAP = {
  HISTORY_SEC: 30,
  // Z：時間。今 = 0、1 秒 = 0.6 単位で奥（−Z）へ（30 秒 = 18 単位で、ほかの軸と同じくらいの長さ）。
  Z_PER_SEC: 0.6,
  z: (age) => -age * 0.6,
  // Y：F0。MIDI ノート番号で線形（＝周波数の対数）。C4(60) = 0、1 オクターブ = 4 単位。
  Y_PER_OCT: 4, Y_MIDI_MIN: 36, Y_MIDI_MAX: 84,            // C2〜C6
  y: (f0) => (69 + 12 * Math.log2(f0 / 440) - 60) / 12 * 4,
  // X：スペクトル重心。log2(Hz / 1000) × 3。1kHz = 0、1 オクターブ = 3 単位。
  X_PER_OCT: 3, X_HZ_MIN: 125, X_HZ_MAX: 8000,
  x: (hz) => Math.log2(hz / 1000) * 3,
  // 色：RMS を −60〜−6 dBFS で 0〜1 に線形化し、青→紫→ピンク→白。範囲外は端の色。
  RMS_LO: -60, RMS_HI: -6,
  // 透明度：aperiodicity 0〜0.15 を 不透明 1.0〜0.25 に線形対応（YIN の有声判定閾値が 0.15）。
  AP_MAX: 0.15, ALPHA_MIN: 0.25,
  // 前後のフレームが 50ms 以上離れる、またはどちらかが無声なら線を切る（補間しない）。
  GAP_SEC: 0.05,
};
const Y_MIN = MAP.y(440 * 2 ** ((MAP.Y_MIDI_MIN - 69) / 12)), Y_MAX = MAP.y(440 * 2 ** ((MAP.Y_MIDI_MAX - 69) / 12));
const X_MIN = MAP.x(MAP.X_HZ_MIN), X_MAX = MAP.x(MAP.X_HZ_MAX);
const Z_MIN = MAP.z(MAP.HISTORY_SEC);

const STOPS = [[0.23, 0.36, 1.0], [0.64, 0.36, 1.0], [1.0, 0.37, 0.82], [1.0, 0.94, 0.98]];
function rmsColor(db, out) {
  const t = Math.max(0, Math.min(1, (db - MAP.RMS_LO) / (MAP.RMS_HI - MAP.RMS_LO)));
  const x = t * (STOPS.length - 1), k = Math.min(STOPS.length - 2, x | 0), f = x - k;
  for (let j = 0; j < 3; j++) out[j] = STOPS[k][j] + (STOPS[k + 1][j] - STOPS[k][j]) * f;
  return out;
}
const alphaOf = (ap) => 1 - (1 - MAP.ALPHA_MIN) * Math.max(0, Math.min(1, (ap ?? MAP.AP_MAX) / MAP.AP_MAX));

// ---------- scene ----------
const host = document.getElementById('scene3d');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: false });
renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
host.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x0a0822, 34, 64);
const camera = new THREE.PerspectiveCamera(48, 1, 0.1, 200);
const HOME = { pos: new THREE.Vector3(19, 8, 15), target: new THREE.Vector3(0, -0.5, -8) };
camera.position.copy(HOME.pos);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(HOME.target);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.minDistance = 6; controls.maxDistance = 80;
controls.update();

// --- guides ---
const guide = new THREE.Group(); scene.add(guide);
function lines(pts, color, opacity) {
  const g = new THREE.BufferGeometry().setFromPoints(pts);
  return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
}
function label(text, color, scale = 1) {
  const c = document.createElement('canvas'), g = c.getContext('2d'), fs = 44;
  g.font = `600 ${fs}px "Exo 2", "Noto Sans JP", sans-serif`;
  const w = Math.ceil(g.measureText(text).width) + 16; c.width = w; c.height = fs + 16;
  g.font = `600 ${fs}px "Exo 2", "Noto Sans JP", sans-serif`; g.fillStyle = color; g.textBaseline = 'middle';
  g.shadowColor = color; g.shadowBlur = 10; g.fillText(text, 8, c.height / 2);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false }));
  const h = 1.0 * scale; s.scale.set(h * c.width / c.height, h, 1);
  return s;
}
{
  const P = (x, y, z) => new THREE.Vector3(x, y, z);
  // floor grid (Y_MIN): X ticks every octave of centroid, Z ticks every 5 s
  const floor = [], wall = [], frame = [];
  for (let hz = MAP.X_HZ_MIN; hz <= MAP.X_HZ_MAX + 1; hz *= 2) { const x = MAP.x(hz); floor.push(P(x, Y_MIN, 0), P(x, Y_MIN, Z_MIN)); }
  for (let s = 0; s <= MAP.HISTORY_SEC; s += 5) { const z = MAP.z(s); floor.push(P(X_MIN, Y_MIN, z), P(X_MAX, Y_MIN, z)); wall.push(P(X_MIN, Y_MIN, z), P(X_MIN, Y_MAX, z)); }
  // left wall (X_MIN): octave lines of F0
  for (let m = MAP.Y_MIDI_MIN; m <= MAP.Y_MIDI_MAX; m += 12) { const y = MAP.y(440 * 2 ** ((m - 69) / 12)); wall.push(P(X_MIN, y, 0), P(X_MIN, y, Z_MIN)); }
  // "now" frame at z = 0
  frame.push(P(X_MIN, Y_MIN, 0), P(X_MAX, Y_MIN, 0), P(X_MAX, Y_MIN, 0), P(X_MAX, Y_MAX, 0), P(X_MAX, Y_MAX, 0), P(X_MIN, Y_MAX, 0), P(X_MIN, Y_MAX, 0), P(X_MIN, Y_MIN, 0));
  guide.add(lines(floor, 0x7a6cff, 0.22), lines(wall, 0xb07bff, 0.2), lines(frame, 0x59d8ff, 0.45));
  for (let m = MAP.Y_MIDI_MIN; m <= MAP.Y_MIDI_MAX; m += 12) {
    const s = label('C' + (m / 12 - 1), '#ff9be8'); s.position.set(X_MIN - 1.5, MAP.y(440 * 2 ** ((m - 69) / 12)), 0.2); guide.add(s);
  }
  for (let hz = 250; hz <= MAP.X_HZ_MAX + 1; hz *= 2) {
    const s = label(hz >= 1000 ? hz / 1000 + 'k' : String(hz), '#9fd8ff'); s.position.set(MAP.x(hz), Y_MIN - 0.9, 0.6); guide.add(s);
  }
  for (let sec = 10; sec <= MAP.HISTORY_SEC; sec += 10) { const s = label('−' + sec + 's', '#b9b0e6', 0.9); s.position.set(X_MAX + 1.4, Y_MIN, MAP.z(sec)); guide.add(s); }
  const ax = [['F0 ↑', '#ff9be8', X_MIN - 1.0, Y_MAX + 1.0, 0], ['明るさ（重心）→', '#9fd8ff', X_MAX - 6, Y_MIN - 2.4, 1.6], ['奥が過去', '#b9b0e6', X_MAX + 1.4, Y_MIN + 2.6, Z_MIN * 0.75]];
  for (const [t, c, x, y, z] of ax) { const s = label(t, c, 0.85); s.position.set(x, y, z); guide.add(s); }
}

// --- trajectory ---
const CAP = 6000;
const dot = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.35, 'rgba(255,255,255,.75)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c);
})();
const pPos = new Float32Array(CAP * 3), pCol = new Float32Array(CAP * 4);
const pGeo = new THREE.BufferGeometry();
pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
pGeo.setAttribute('color', new THREE.BufferAttribute(pCol, 4).setUsage(THREE.DynamicDrawUsage));
const points = new THREE.Points(pGeo, new THREE.PointsMaterial({ size: 0.34, map: dot, vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false, sizeAttenuation: true }));
points.frustumCulled = false; scene.add(points);

const lPos = new Float32Array(CAP * 2 * 3), lCol = new Float32Array(CAP * 2 * 4);
const lGeo = new THREE.BufferGeometry();
lGeo.setAttribute('position', new THREE.BufferAttribute(lPos, 3).setUsage(THREE.DynamicDrawUsage));
lGeo.setAttribute('color', new THREE.BufferAttribute(lCol, 4).setUsage(THREE.DynamicDrawUsage));
const line = new THREE.LineSegments(lGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
line.frustumCulled = false; scene.add(line);

// head marker + its projections onto the walls (helps reading values)
const head = new THREE.Mesh(new THREE.SphereGeometry(0.28, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffffff }));
const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: dot, color: 0xff5fd2, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
halo.scale.set(2.4, 2.4, 1);
const drop = lines([new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()], 0x59d8ff, 0.55);
scene.add(head, halo, drop);
head.visible = halo.visible = drop.visible = false;

// reference (お手本) ghost trajectory — same mapping, cyan
const gPos = new Float32Array(CAP * 3), gCol = new Float32Array(CAP * 4);
const gGeo = new THREE.BufferGeometry();
gGeo.setAttribute('position', new THREE.BufferAttribute(gPos, 3).setUsage(THREE.DynamicDrawUsage));
gGeo.setAttribute('color', new THREE.BufferAttribute(gCol, 4).setUsage(THREE.DynamicDrawUsage));
const gPts = new THREE.Points(gGeo, new THREE.PointsMaterial({ size: 0.3, map: dot, vertexColors: true, transparent: true, opacity: 0.5, depthWrite: false, sizeAttenuation: true }));
const glPos = new Float32Array(CAP * 2 * 3), glCol = new Float32Array(CAP * 2 * 4);
const glGeo = new THREE.BufferGeometry();
glGeo.setAttribute('position', new THREE.BufferAttribute(glPos, 3).setUsage(THREE.DynamicDrawUsage));
glGeo.setAttribute('color', new THREE.BufferAttribute(glCol, 4).setUsage(THREE.DynamicDrawUsage));
const gLine = new THREE.LineSegments(glGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
gPts.frustumCulled = gLine.frustumCulled = false; scene.add(gPts, gLine);
const AHEAD_SEC = 2;
function rebuildGhost(rv, tNow) {
  let np = 0, nl = 0, prev = null;
  if (rv) for (const r of rv.frames) {
    if (np >= CAP) break;
    if (!r.f0 || !r.centroid) { prev = null; continue; }
    const age = tNow - rv.toMic(r.t);
    if (age < -AHEAD_SEC || age > MAP.HISTORY_SEC) { prev = null; continue; }
    const x = Math.max(X_MIN, Math.min(X_MAX, MAP.x(r.centroid))), y = MAP.y(r.f0), z = MAP.z(age);
    if (y < Y_MIN - 0.5 || y > Y_MAX + 0.5) { prev = null; continue; }
    const a = alphaOf(r.ap) * (age < 0 ? 0.55 : 0.85);
    gPos.set([x, y, z], np * 3); gCol.set([0.35, 0.85, 1.0, a], np * 4); np++;
    if (prev && r.t - prev.t <= MAP.GAP_SEC + 1e-6) { glPos.set([prev.x, prev.y, prev.z, x, y, z], nl * 6); glCol.set([0.35, 0.85, 1.0, prev.a, 0.35, 0.85, 1.0, a], nl * 8); nl++; }
    prev = { t: r.t, x, y, z, a };
  }
  gGeo.setDrawRange(0, np); gGeo.attributes.position.needsUpdate = true; gGeo.attributes.color.needsUpdate = true;
  glGeo.setDrawRange(0, nl * 2); glGeo.attributes.position.needsUpdate = true; glGeo.attributes.color.needsUpdate = true;
}

let lastKey = '';
const tmp = [0, 0, 0];
function rebuild() {
  const st = window.MimiState; if (!st) return;
  const h = st.hist, n = h.length;
  const rv = st.refView;
  const key = n + ':' + (n ? h[n - 1].t : 0) + ':' + (rv ? rv.key : '');
  if (key === lastKey) return; lastKey = key;
  const tNow = n ? h[n - 1].t : 0;
  rebuildGhost(n ? rv : null, tNow);
  let np = 0, nl = 0, prev = null, headP = null;
  for (let i = 0; i < n && np < CAP; i++) {
    const p = h[i];
    const ok = p.f0 && p.centroid; // 片方でも欠けたら描かない（補わない）
    if (!ok) { prev = null; continue; }
    const x = Math.max(X_MIN, Math.min(X_MAX, MAP.x(p.centroid)));
    const y = MAP.y(p.f0), z = MAP.z(tNow - p.t);
    if (y < Y_MIN - 0.5 || y > Y_MAX + 0.5) { prev = null; continue; }
    rmsColor(p.rmsDb, tmp); const a = alphaOf(p.ap);
    pPos.set([x, y, z], np * 3); pCol.set([tmp[0], tmp[1], tmp[2], a], np * 4); np++;
    if (prev && p.t - prev.t <= MAP.GAP_SEC + 1e-6) {
      lPos.set([prev.x, prev.y, prev.z, x, y, z], nl * 6);
      lCol.set([prev.c[0], prev.c[1], prev.c[2], prev.a, tmp[0], tmp[1], tmp[2], a], nl * 8); nl++;
    }
    prev = { t: p.t, x, y, z, a, c: tmp.slice() };
    if (i === n - 1) headP = prev;
  }
  pGeo.setDrawRange(0, np); pGeo.attributes.position.needsUpdate = true; pGeo.attributes.color.needsUpdate = true;
  lGeo.setDrawRange(0, nl * 2); lGeo.attributes.position.needsUpdate = true; lGeo.attributes.color.needsUpdate = true;
  head.visible = halo.visible = drop.visible = !!headP;
  if (headP) {
    head.position.set(headP.x, headP.y, headP.z); halo.position.copy(head.position);
    halo.material.color.setRGB(headP.c[0], headP.c[1], headP.c[2]);
    const a = drop.geometry.attributes.position;
    a.setXYZ(0, headP.x, headP.y, headP.z); a.setXYZ(1, headP.x, Y_MIN, headP.z);
    a.setXYZ(2, headP.x, headP.y, headP.z); a.setXYZ(3, X_MIN, headP.y, headP.z); a.needsUpdate = true;
  }
  const info = document.getElementById('s3dCount');
  if (info) info.textContent = `${np} 点・${n ? Math.min(MAP.HISTORY_SEC, tNow - h[0].t).toFixed(0) : 0}s`;
}

// ---------- loop (independent of analysis rate) ----------
let visible = true;
new IntersectionObserver((e) => { visible = e[0].isIntersecting; }).observe(host);
function resize() {
  const w = host.clientWidth, h = host.clientHeight;
  if (!w || !h) return;
  const c = renderer.domElement;
  if (c.width !== Math.round(w * renderer.getPixelRatio()) || c.height !== Math.round(h * renderer.getPixelRatio())) {
    renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
    if (!placed) { camera.position.copy(homePos(camera.aspect)); controls.update(); placed = true; }
  }
}
// 縦長の画面では箱全体が入るようにカメラを引く
function homePos(aspect) {
  const k = aspect < 1.2 ? Math.pow(1.2 / aspect, 0.9) : 1;
  return HOME.pos.clone().sub(HOME.target).multiplyScalar(k).add(HOME.target);
}
let placed = false;
function loop() {
  requestAnimationFrame(loop);
  if (!visible || document.hidden) return;
  resize(); rebuild(); controls.update();
  renderer.render(scene, camera);
}
requestAnimationFrame(loop);

document.getElementById('s3dReset')?.addEventListener('click', () => {
  controls.target.copy(HOME.target); camera.position.copy(homePos(camera.aspect)); controls.update();
});
window.MimiScene = { MAP, renderer, camera, controls, scene };
