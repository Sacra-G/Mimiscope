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
- [ ] Phase 3：音色分析（MFCC、F1〜F4、Spectral Centroid / Tilt、HNR、Jitter / Shimmer）
- [ ] Phase 4：声の比較（参照音声アップロード、同時可視化、時間同期、誤差表示、区間比較）

開発仕様は [docs/SPEC.md](docs/SPEC.md)。
