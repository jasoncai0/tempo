import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { speechParts } from '../public/pcm-player.js'
import { createVoice } from '../public/voice.js'
import { handleVoice } from '../server/voice.ts'

function browser(t) {
  let stream, sent, started
  const nodes = [], events = [], errors = []
  const clock = performance.now()
  const pcm = new Uint8Array(3840)
  pcm.set([0,128,255,127])
  class Context {
    state = 'running'
    destination = {}
    get currentTime() { return (performance.now()-clock)/1000 }
    async resume() {}
    createGain() { return {gain:{value:1,cancelScheduledValues(){},setValueAtTime(){},linearRampToValueAtTime(){}},connect(){},disconnect(){}} }
    createBuffer(channels,length,rate) {
      const data = new Float32Array(length)
      assert.equal(channels,1); assert.equal(rate,24000)
      return {getChannelData:() => data,duration:length/rate}
    }
    createBufferSource() {
      let timer
      const node = {connect(){},disconnect(){},start(at) {
        this.at = at; nodes.push(this)
        timer = setTimeout(() => this.onended?.(), Math.max(0,at-this.context.currentTime+this.buffer.duration)*1000)
      },context:this,stop() {this.stopped=true;clearTimeout(timer);this.onended?.()}}
      return node
    }
  }
  const prev = globalThis.AudioContext
  globalThis.AudioContext = Context
  t.after(() => {globalThis.AudioContext = prev})
  t.mock.method(globalThis,'fetch',async (url,init) => {
    if (url === '/api/inbox/pending') return Response.json({segments:[],sequence:0})
    assert.equal(url,'/api/voice/speech')
    sent = JSON.parse(init.body)
    return new Response(new ReadableStream({
      start(c) {
        stream=c
        init.signal.addEventListener('abort',() => c.error(init.signal.reason),{once:true})
        c.enqueue(pcm.slice(0,1)); c.enqueue(pcm.slice(1))
      }
    }))
  })
  const voice=createVoice({onTrace:e=>events.push(e),onError:e=>errors.push(e)})
  const first = new Promise(resolve => {started=resolve})
  return {voice,nodes,events,errors,first,get sent(){return sent},end(tail){if(tail)stream.enqueue(tail);stream.close()},begin() {
    return voice.speak('先听这句话。',{voice:'onyx',turnId:'a',onPlaybackStart:started})
  }}
}

test('playback-only mode streams the first samples before response end, preserving split little-endian samples', {timeout:2500},async t => {
  const h=browser(t)
  await h.voice.enablePlayback()
  const done=h.begin()
  await h.first
  assert.deepEqual(h.sent,{text:'先听这句话。',format:'pcm',voice:'onyx',turnId:'a'})
  assert.deepEqual(h.events.map(e=>e.type),['voice.playback.start'])
  const data=h.nodes[0].buffer.getChannelData(0)
  assert.equal(data[0],-1);assert.equal(data[1],32767/32768)
  await sleep(15);h.end()
  assert.equal(await done,true)
  assert.deepEqual(h.events.map(e=>e.type),['voice.playback.start','voice.playback.streamEnd'])
  assert.ok(h.events[1].at >= h.events[0].at+10)
  assert.ok(h.events.every(e=>e.turnId==='a'))
  assert.deepEqual(h.errors,[])
})

test('stopping an unfinished response aborts transport and stops every queued source', {timeout:2500},async t => {
  const h=browser(t)
  await h.voice.enablePlayback()
  const done=h.begin()
  await h.first
  await sleep(1)
  h.voice.stopSpeaking('onset-1')
  assert.equal(await done,false)
  assert.ok(h.nodes.length && h.nodes.every(node=>node.stopped))
  const stopped=h.events.at(-1)
  assert.equal(stopped.type,'voice.playback.stopped')
  assert.equal(stopped.segmentId,'onset-1')
  assert.deepEqual(h.errors,[])
})

test('speech HTTP route streams the selected PCM voice, validates choices, and retains the default MP3 contract',async t=>{
  const network=globalThis.fetch
  const key=process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY ||= 'test'
  t.after(()=>{if(key===undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY=key})
  const requests=[]
  let second
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/audio/speech')
    requests.push(JSON.parse(options.body))
    return new Response(new ReadableStream({start(c){
      c.enqueue(new Uint8Array([1,2]))
      second=()=>{c.enqueue(new Uint8Array([3,4]));c.close()}
    }}))
  })
  const server=http.createServer((req,res)=>void handleVoice(req,res,req.url))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();server.close()})
  const post=body=>network('http://127.0.0.1:'+server.address().port+'/api/voice/speech',{method:'POST',body:JSON.stringify(body)})
  for(const [body,format,voice,mime] of [
    [{text:'你好',format:'pcm',voice:'alloy'},'pcm','alloy',/audio\/pcm/],
    [{text:'你好'},'mp3','coral',/audio\/mpeg/]
  ]){
    const res=await post(body)
    const reader=res.body.getReader()
    assert.match(res.headers.get('content-type'),mime)
    assert.equal(requests.at(-1).response_format,format);assert.equal(requests.at(-1).voice,voice)
    assert.deepEqual([...(await reader.read()).value],[1,2])
    second()
    assert.deepEqual([...(await reader.read()).value],[3,4])
    assert.ok((await reader.read()).done)
  }
  for(const input of [{voice:'bogus'},{format:'sse'}]) assert.equal((await post({text:'测试',...input})).status,400)
  assert.equal(requests.length,2)
})

test('a truncated final sample cannot mark a spoken approval preview as fully heard', {timeout:2500},async t=>{
  const h=browser(t)
  await h.voice.enablePlayback()
  const complete=h.begin()
  await h.first
  h.end(Uint8Array.of(128))
  assert.equal(await complete,false)
  assert.match(h.errors[0],/半个采样/)
  assert.ok(!h.events.some(e=>e.type==='voice.playback.streamEnd'))
})

test('long paragraphs and sentence boundaries preserve the full spoken text in bounded requests',()=>{
  const text='先说一句。'+'邀请😀'.repeat(820)+'。最后一句！'
  const parts=speechParts(text)
  assert.equal(parts.join(''),text)
  assert.ok(parts.every(p=>p.length<=480 && p.isWellFormed()))
})
