# Mimiscope — 3D Voice Analyzer

声を「見て」真似るためのツール。Sacra-G 製。

マイクの声をリアルタイムで解析し、音響特徴量を可視化するWebアプリ。最終目的は、お手本の声と自分の声を比べて声真似の精度を上げること。

GitHub Pages で配信する（マイクは HTTPS でのみ使える）。ビルド不要の静的ファイルのみ。

## 構成

```
index.html               UI
css/style.css
js/capture-worklet.js    AudioWorklet：マイク音声をモノラル化し、512サンプルごとに Worker へ直送
js/analysis-worker.js    Web Worker：特徴量の計算（メインスレッドをブロックしない）
js/dsp.js                解析コア（RMS / YIN / FFT）。マイクと参照音声の両方に同じものを使う
js/main.js               メインスレッド：2D描画と UI（requestAnimationFrame）
js/scene3d.js            Phase 2：Three.js による 3D 軌跡（独自の描画ループ）
vendor/                  Three.js r170（three.module.min.js, OrbitControls.js）。CDN に依存しない
test/dsp.test.js         合成音でのテスト（node test/dsp.test.js）
```

データの流れ：`Mic → AudioWorklet ─(MessageChannel)→ Worker ─→ Main(描画)`。
AudioWorklet と Worker はメインスレッドを経由せず直接つながる。解析頻度（約86〜94回/秒）と描画FPSは独立している。

## 特徴量の定義（Phase 1）

| 特徴量 | 方法 | 単位 |
|---|---|---|
| RMS | 直近40msの矩形窓での二乗平均平方根を 20·log10 | dBFS（フルスケール正弦波＝−3.0） |
| F0 | YIN。窓25ms、探索70〜1000Hz、閾値0.15、放物線補間 | Hz |
| 無声判定 | YINの閾値を下回る谷がない、またはRMSが−55dBFS未満 → F0は null（補わない） | — |
| aperiodicity | YINの累積平均正規化差分 d′(τ) | 0〜1 |
| オクターブ補正 | 直近7フレームの生F0の中央値に対し 1.8倍超→÷2、0.56倍未満→×2。生値は `f0Raw` に残し、補正フレームは `octaveFixed` | — |
| スペクトル | 4096点 Hann FFT。10·log10\|X\|² − 20·log10(N/4)（振幅Aの正弦波のピーク＝20·log10 A） | dB |
| スペクトル重心 | 同じFFTのパワーで重み付けした周波数の平均 Σf·P/ΣP（50〜8000Hz）。RMSがゲート未満なら null | Hz |

## 音色の特徴量（Phase 3）

| 特徴量 | 方法 | 単位 |
|---|---|---|
| MFCC c0〜c12 | 25ms・プリエンファシス0.97・Hamming・2048点FFTパワー → 26本のメル三角フィルタ（0〜8kHz）→ ln → 直交DCT-II | なし |
| F1〜F4 | 約11kHzに間引き → 30ms Hamming → プリエンファシス(50Hz〜) → 自己相関法LPC（次数10、Levinson-Durbin）→ 多項式の根（Durand–Kerner）。90Hz超・帯域幅400Hz未満を低い順に。足りなければ null | Hz |
| Spectral Tilt | 倍音（h·F0±3%の最大dB、5kHzまで、3本以上）を log2(周波数) に回帰した傾き | dB/oct |
| HNR | 周期τ±1サンプルでの直近3周期の正規化相関rの最大 → 10·log10(r/(1−r))。r≤0.9999（最大40dB） | dB |
| Jitter / Shimmer（local） | 直近0.4秒がすべて有声のとき、正のピークを周期ごとに追跡。隣接周期差の平均÷平均周期、隣接ピーク振幅差の平均÷平均振幅。10周期以上 | % |

いずれも無声・無音のフレームでは null（MFCC は RMS がゲート以上なら計算）。`node test/timbre.test.js` で、答えが分かっている合成音に対する値を確認できる（フォルマント 700/1220/2600/3400Hz → 755/1245/2568/3314、Tilt −6/−12 → −6.1/−12.1、HNR 30/15dB → 30.1/15.0 など）。Jitter/Shimmer は Praat と完全には一致しない簡易版。

## 3D の写像（Phase 2、固定スケール）

| 要素 | 特徴量 | 正規化 |
|---|---|---|
| Z | 時間 | 今＝0、1秒＝0.6単位で奥へ。30秒保持 |
| Y | F0 | (MIDI−60)/12×4。C4＝0、1オクターブ＝4単位、C2〜C6 |
| X | スペクトル重心 | log2(Hz/1000)×3。1kHz＝0、125Hz〜8kHz（範囲外は端に寄せる） |
| 色 | RMS | −60〜−6 dBFS を 0〜1 に線形、青→紫→ピンク→白 |
| 透明度 | aperiodicity | 0〜0.15 を 不透明 1.0〜0.25 に線形 |

F0・重心のどちらかが無いフレームは描かない。前後50ms以上離れた点は線でつながない（補間しない）。スケールは固定なので、Phase 4 の参照音声も同じ空間に置ける。

入力のノイズ除去・エコー除去・自動ゲインは既定でオフ（ブラウザの加工で特徴量が変わるため）。

## フェーズ

- [x] Phase 1：リアルタイム音声取得（マイク開始・停止、音量、RMS、F0、FFT、処理分離）
- [x] Phase 2：Three.js による3D可視化（特徴量→座標、軌跡、色、カメラ操作、30秒保持）
- [x] Phase 3：音色分析（MFCC、F1〜F4、Spectral Centroid / Tilt、HNR、Jitter / Shimmer）
- [x] Phase 4：声の比較（参照音声アップロード、同時可視化、時間同期、誤差表示、区間比較）

## 声の比較（Phase 4）

- **お手本の読み込み**：音声・動画ファイル（iPhoneの .mov も mp4box.js で音声を取り出す）を 48kHz モノラルにして、マイクと同じ `dsp.js` を別 Worker（`analysis-worker.js` の offline モード）でかける。10分まで。
- **区間選択**：概要図をドラッグ（タップでそのフレーズ）。比較は120秒まで。
- **一緒に録る**：お手本の再生とマイクの録音を同じ AudioContext の時計で動かす。3D・Pitch Track・F1-F2 図に、お手本を水色で重ねる（2秒先まで表示）。録った音声も保持して区間ごとに聴き比べられる。
- **時間合わせ**：再生時刻（遅れ補正つき）か DTW（再生時刻を中心に±1.7秒の帯、距離＝半音差/3＋有声無声の食い違い1.5＋MFCC距離/15）。
- **誤差**：両方に値があるフレームだけを比べる。F0 はセント、明るさ・F1・F2 は比率、Tilt・HNR・Jitter・Shimmer は差、声色は MFCC 距離、強弱は平均を引いた形の差。区間（有声のまとまり）ごとにも同じ指標を出す。

`js/compare.js` が担当。合成音のテスト（お手本を40¢低く・0.8秒遅らせた音を疑似マイクに入れる）で、DTW は 声の高さ −39¢、F1/F2 −2%（再サンプリングで実際に約2%下がる）を出した。

開発仕様は [docs/SPEC.md](docs/SPEC.md)。
