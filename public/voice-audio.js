function pcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i=0;i<samples.length;i++) {
    const v = Math.max(-1,Math.min(1,samples[i]));
    out[i] = Math.trunc(v * (v < 0 ? 32768 : 32767));
  }
  return out;
}

// Frames from the worklet are 20 ms at 24 kHz. Browser echo cancellation
// runs on the microphone track before this detector receives audio.
export function createDetector({onStart,onChunk,onEnd,hold=()=>false}) {
  let active = null, silence = 0, consecutive = 0, background = 0.002;
  const lead = [];
  function end() {
    if (active!==null) onEnd(active);
    active=null; silence=0; consecutive=0; lead.length=0;
  }
  function push(frame) {
    let energy=0;
    for (const sample of frame) energy+=sample*sample;
    const level = Math.sqrt(energy/frame.length);
    const high = Math.max(0.008,background*3.2), low = Math.max(0.005,background*1.8);
    if (active===null) {
      lead.push(frame); if (lead.length>9) lead.shift();
      if (level>=high) consecutive++;
      else { consecutive=0; background=0.97*background+0.03*Math.min(level,0.012); }
      if (consecutive<2) return;
      active=onStart(); silence=0;
      for (const f of lead) onChunk(active,pcm16(f));
      lead.length=0;
      return;
    }
    onChunk(active,pcm16(frame));
    silence=level>=low ? 0 : silence+1;
    if (silence>=15 && !hold()) end();
  }
  return {push,end};
}

export async function microphone(onFrame, onLoss, signal) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) {
    throw Error('此浏览器无法采集麦克风，请用 Chrome 或 Safari 在本机打开。');
  }
  const context = new AudioContext();
  let stream, node, source, closed=false;
  function stopTracks() {
    for (const track of stream?.getTracks() || []) { track.onended=null; track.stop(); }
  }
  const close = () => {
    if (closed) return;
    closed=true;
    signal?.removeEventListener('abort',close);
    stopTracks();
    if (node) { node.port.onmessage=null; node.disconnect(); }
    source?.disconnect(); void context.close().catch(()=>{});
  };
  signal?.addEventListener('abort',close,{once:true});
  try {
    // Resume within the call button's user gesture (important on Safari).
    await context.resume();
    signal?.throwIfAborted();
    stream = await navigator.mediaDevices.getUserMedia({audio:{
      channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true
    }});
    // Permission may be granted after the user released Fn. Stop that late stream too.
    if (closed) { stopTracks(); signal.throwIfAborted(); }
    await context.audioWorklet.addModule('/voice-worklet.js');
    signal?.throwIfAborted();
    source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context,'viki-microphone');
    node.port.onmessage = e=>onFrame(e.data);
    for (const track of stream.getAudioTracks()) track.onended=()=>onLoss();
    source.connect(node); node.connect(context.destination); // Worklet output is always silent.
    return {close, context, mute(value) { for (const track of stream.getAudioTracks()) track.enabled=!value; }};
  } catch (error) {
    close();
    if (error.name==='NotAllowedError') throw Error('没有获得麦克风权限，请在浏览器中允许后重试。');
    if (error.name==='NotFoundError') throw Error('没有找到可用麦克风。');
    throw error;
  }
}
