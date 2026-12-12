import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as turn} from 'node:timers/promises'
import {createVoice} from '../public/voice.js'
import {createDetector} from '../public/voice-audio.js'

const frame=n=>new Float32Array(480).fill(n)
test('held speech keeps one audio segment across a long pause and commits on release',()=>{
  const samples=[], ended=[]
  const detector=createDetector({hold:()=>true,onStart:()=>'segment',onChunk:(id,data)=>samples.push([id,data[0]]),onEnd:id=>ended.push(id)})
  for(const level of [0.4,0.4,...Array(30).fill(0),0.3]) detector.push(frame(level))
  assert.deepEqual(ended,[]);detector.end()
  assert.deepEqual(ended,['segment'])
  assert.equal(samples.length,33)
})

function fixture(t,{permission,start}={}) {
  const events=[], tracks=[],nodes=[],streams=new Map(),sent=[],requests=[],errors=[],connections=[],settled=[]
  function replace(name,value) {
    const previous=Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{value,configurable:true})
    t.after(()=>{if(previous)Object.defineProperty(globalThis,name,previous);else delete globalThis[name]})
  }
  replace('navigator',{mediaDevices:{getUserMedia:async()=>{
    if(permission)await permission.promise
    const track={stop(){this.stopped=true}};tracks.push(track);return {getTracks:()=>[track],getAudioTracks:()=>[track]}
  }}})
  replace('AudioContext',class {
    state='running';audioWorklet={addModule:async()=>{}};destination={}
    resume(){return Promise.resolve()}
    close(){this.state='closed';return Promise.resolve()}
    createMediaStreamSource(){return {connect(){},disconnect(){}}}
  })
  replace('AudioWorkletNode',class {
    port={};constructor(){nodes.push(this)}
    connect(){} disconnect(){}
  })
  replace('EventSource',class {
    constructor(url){
      this.id=url.split('/')[3];streams.set(this.id,this)
      queueMicrotask(()=>this.emit({type:'ready'}))
    }
    emit(event){this.onmessage?.({data:JSON.stringify(event)})}
    close(){this.closed=true}
  })
  let counter=0
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=init.body && JSON.parse(init.body)
    requests.push({url,body})
    if(url==='/api/inbox/pending')return Response.json({segments:[],sequence:0})
    if(url==='/api/voice/start'){
      const id='c'+(++counter)
      if(counter===1 && start) await start.promise
      return Response.json({connectionId:id})
    }
    if(url==='/api/voice/correct')return Response.json({text:body.text})
    return Response.json({ok:true})
  })
  const voice=createVoice({onTrace:e=>events.push(e),onSubmit:async m=>sent.push(m),onError:e=>errors.push(e),
    onConnection:(value,detail)=>connections.push([value,detail]),onHoldSettled:id=>settled.push(id)})
  t.after(()=>voice.disconnect())
  function push(index,n=0.3,count=4){for(let i=0;i<count;i++)nodes[index].port.onmessage?.({data:frame(n)})}
  return {voice,tracks,nodes,streams,sent,requests,errors,connections,settled,push,events}
}

test('release stops tracks before a delayed ASR connection, replays buffered words once, and isolates a second hold',async t=>{
  const start=Promise.withResolvers(),h=fixture(t,{start})
  const first=h.voice.connect({pushToTalk:true});await turn()
  h.push(0);h.push(0,0,800)
  const released=h.voice.releaseCapture()
  assert.equal(h.tracks[0].stopped,true)
  assert.equal(h.connections.at(-1)[1].releasedHold,true)
  const next=await h.voice.connect({pushToTalk:true});h.push(1)
  start.resolve()
  const firstId=await first;await turn()
  const ending=h.requests.find(r=>r.url==='/api/voice/'+firstId+'/audio' && r.body.packets.some(p=>p.end))
  assert.ok(ending)
  const audio=h.requests.filter(r=>r.url==='/api/voice/'+firstId+'/audio').flatMap(r=>r.body.packets).filter(p=>p.audio)
  assert.equal(audio.reduce((n,p)=>n+Buffer.from(p.audio,'base64').length,0),804*480*2)
  const id=ending.body.packets.find(p=>p.end).id
  h.streams.get(firstId).emit({type:'final',id,text:'第一句'})
  await released
  assert.deepEqual(h.sent.map(m=>m.text),['第一句'])
  assert.deepEqual(h.settled,[firstId]);assert.equal(h.streams.get(firstId).closed,true)
  assert.ok(!h.tracks[1].stopped);assert.ok(!h.streams.get(next).closed)
  assert.deepEqual(h.errors,[])
})

test('release before microphone permission never leaves the granted track running or starts transcription',async t=>{
  const permission=Promise.withResolvers(),h=fixture(t,{permission})
  const connecting=h.voice.connect({pushToTalk:true});await turn()
  await h.voice.releaseCapture()
  permission.resolve();await connecting;await turn()
  assert.ok(h.tracks[0].stopped)
  assert.ok(!h.requests.some(r=>r.url==='/api/voice/start'))
  assert.ok(!h.connections.some(([connected])=>connected))
  assert.deepEqual(h.sent,[])
})
