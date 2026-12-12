// OpenAI raw PCM is signed 16-bit little-endian mono at 24 kHz.
const rate = 24000
const blockSize = 1920 // 40 milliseconds, including both bytes of each sample
const maxLead = 1.2

export function createPcmPlayer(context,onStart) {
  const gain = context.createGain()
  gain.connect(context.destination)
  const active = new Map()
  const block = new Uint8Array(blockSize)
  let used = 0, nextAt = 0, started = false, stopped = false

  async function schedule() {
    while (!stopped && nextAt-context.currentTime > maxLead && active.size) {
      await active.values().next().value.ended
    }
    if (stopped || !used) return
    const length = used/2
    const buffer = context.createBuffer(1,length,rate)
    const channel = buffer.getChannelData(0)
    const view = new DataView(block.buffer,0,used)
    for(let i=0;i<length;i++) channel[i] = view.getInt16(i*2,true)/32768
    used = 0
    const node = context.createBufferSource()
    node.buffer = buffer
    node.connect(gain)
    const {promise:ended,resolve} = Promise.withResolvers()
    active.set(node,{ended,resolve})
    node.onended = () => {
      active.delete(node)
      node.disconnect()
      if (stopped && !active.size) gain.disconnect()
      resolve()
    }
    const at = Math.max(context.currentTime,nextAt)
    node.start(at)
    nextAt = at+buffer.duration
    if (!started) { started=true; onStart() }
  }
  async function push(bytes) {
    for(let offset=0;offset<bytes.length && !stopped;) {
      const n = Math.min(bytes.length-offset,block.length-used)
      block.set(bytes.subarray(offset,offset+n),used)
      offset += n; used += n
      if (used === block.length) await schedule()
    }
  }
  // Each HTTP response is a separate PCM stream. A dangling half-sample at
  // EOF indicates a truncated response; byte splits between packets are legal.
  async function endStream() {
    if (used%2) throw Error('音频流在半个采样处中断。')
    await schedule()
  }
  async function finish() {
    await Promise.all([...active.values()].map(entry=>entry.ended))
    if (!stopped) gain.disconnect()
    return started && !stopped
  }
  function stop() {
    if (stopped) return
    stopped=true
    const now=context.currentTime, end=now+0.012
    gain.gain.cancelScheduledValues(now)
    gain.gain.setValueAtTime(gain.gain.value,now)
    gain.gain.linearRampToValueAtTime(0,end)
    for(const [node,entry] of active) {
      try { node.stop(end) } catch { node.disconnect() }
      entry.resolve()
    }
    if (!active.size) gain.disconnect()
  }
  return {push,endStream,finish,stop,get started(){return started}}
}

export function speechParts(text) {
  // Group short sentences into one streaming request. Split long paragraphs at
  // a sentence boundary when possible; retain every character of long clauses.
  const parts=[], maxLength=160
  let current=''
  for(const sentence of text.match(/[^。！？!?\n]+[。！？!?\n]*|[。！？!?\n]+/gu) || []) {
    if (current && current.length+sentence.length>maxLength) {parts.push(current);current=''}
    for (const ch of sentence) {
      if (current.length+ch.length>maxLength) {parts.push(current);current=''}
      current+=ch
    }
  }
  if (current) parts.push(current)
  return parts
}
