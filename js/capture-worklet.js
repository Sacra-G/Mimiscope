// AudioWorklet: マイク入力をモノラル化し、HOP サンプルずつ解析 Worker へ直接送る。
// 計算はしない（オーディオスレッドを軽く保つ）。
const HOP = 512;

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(HOP);
    this.n = 0;
    this.out = null; // MessagePort to the analysis worker
    this.running = true;
    this.port.onmessage = (e) => {
      if (e.data && e.data.port) this.out = e.data.port;
      if (e.data && e.data.stop) this.running = false;
    };
  }
  process(inputs) {
    const inp = inputs[0];
    if (inp && inp.length && this.out) {
      const ch = inp.length, len = inp[0].length;
      for (let i = 0; i < len; i++) {
        let s = 0;
        for (let c = 0; c < ch; c++) s += inp[c][i];
        this.buf[this.n++] = s / ch;
        if (this.n === HOP) {
          // frame index of the LAST sample in this hop
          const endFrame = currentFrame + i + 1;
          this.out.postMessage({ samples: this.buf, endFrame }, [this.buf.buffer]);
          this.buf = new Float32Array(HOP);
          this.n = 0;
        }
      }
    }
    return this.running;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
