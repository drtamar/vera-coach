/**
 * Microphone → 16-bit PCM at the rate a live voice service expects, in ~50 ms
 * chunks, with each chunk's loudness for the local speech detector.
 * Runs on the audio thread. Downsamples by averaging, so it works whatever rate
 * the browser's audio runs at.
 */
class PcmCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.target = options?.processorOptions?.targetRate || 16000;
    this.ratio = sampleRate / this.target;          // e.g. 48000 / 16000 = 3
    this.acc = 0; this.accN = 0; this.pos = 0;
    this.out = new Int16Array(Math.round(this.target * 0.05));
    this.n = 0; this.sq = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.accN++; this.pos++;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.acc / this.accN));
        this.acc = 0; this.accN = 0;
        this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.sq += v * v;
        if (this.n === this.out.length) {
          const pcm = this.out.slice(0).buffer;
          this.port.postMessage({ pcm, rms: Math.sqrt(this.sq / this.n) }, [pcm]);
          this.n = 0; this.sq = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
