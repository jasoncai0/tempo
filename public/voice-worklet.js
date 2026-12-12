// Integrate source samples over exact 24 kHz sample periods. This maintains
// one continuous resampling clock across 128-sample render callbacks.
class VikiMicrophone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.period=sampleRate/24000;
    this.remaining=this.period;
    this.sum=0;
    this.frame=new Float32Array(480);
    this.offset=0;
  }
  process(inputs) {
    const input=inputs[0]?.[0];
    if (!input) return true;
    for (const sample of input) {
      let available=1;
      while (available>1e-9) {
        const used=Math.min(available,this.remaining);
        this.sum+=sample*used;
        this.remaining-=used;
        available-=used;
        if (this.remaining<1e-9) {
          this.frame[this.offset++]=this.sum/this.period;
          this.sum=0; this.remaining=this.period;
          if (this.offset===this.frame.length) {
            this.port.postMessage(this.frame,[this.frame.buffer]);
            this.frame=new Float32Array(480); this.offset=0;
          }
        }
      }
    }
    return true;
  }
}
registerProcessor('viki-microphone',VikiMicrophone);
