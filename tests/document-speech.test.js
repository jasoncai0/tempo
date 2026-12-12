import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createReplyCursor, createSpeechPlayer, playDraftSpeech} from '../public/ui-state.js'
import {speechParts} from '../public/pcm-player.js'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const ref=(taskId,revision)=>({type:'draftVersion',taskId,revision})
const ready=(taskId,revision,extra={})=>({
  id:taskId+'-'+revision,role:'assistant',kind:'draft.ready',text:'短通知',
  document:ref(taskId,revision),speech:{type:'documentBody'},...extra
})
const explicit=(taskId,revision)=>ready(taskId,revision,{kind:'draft.read',speech:{type:'documentBody',explicit:true}})
const state={tasks:[{id:'maya',revision:2},{id:'leo',revision:1}],approvals:[],questions:[]}
const doc=(taskId,revision)=>({taskId,revision,body:'称呼：\n\n会议改到周五。\n\n署名',recipient:taskId==='maya'?'Maya':'Leo',latestRevision:2})

function harness(load) {
  const spoken=[],events=[],errors=[],ordinary=[]
  const player=createSpeechPlayer({
    play:(message,job)=>message.speech?.type==='documentBody' ? playDraftSpeech(message,job,{
      load,trace:event=>events.push(event),
      speak:async(text,start)=>{spoken.push(text);start();return true}
    }) : ordinary.push(message.id),
    stop:()=>{},onError:error=>errors.push(error.message)
  })
  return {player,spoken,events,errors,ordinary}
}

test('a new ready reply fetches and reads only the referenced immutable body, preserving paragraph breaks',async()=>{
  const loads=[], h=harness(async(reference)=>{loads.push(reference);return doc(reference.taskId,reference.revision)})
  h.player.update(state,[ready('maya',2)])
  await tick()
  assert.deepEqual(loads,[ref('maya',2)])
  assert.deepEqual(h.spoken,[doc('maya',2).body])
  assert.deepEqual(h.events.map(e=>[e.type,e.taskId,e.revision,e.messageId,e.source]),[
    ['document.read.started','maya',2,'maya-2','auto'],['document.read.completed','maya',2,'maya-2','auto']
  ])
  assert.ok(h.events.every(e=>Number.isSafeInteger(e.at)))
})

test('mute and resume ignore ready notifications and history, while an explicit new request can read a previous version',async()=>{
  const cursor=createReplyCursor(), old=explicit('maya',1), fresh={...old,id:'read-again'}
  assert.deepEqual(cursor.read({...state,messages:[old]},true,false),[])
  assert.deepEqual(cursor.read({...state,messages:[old,ready('maya',2),fresh]},true,false),[fresh])
  cursor.reset()
  assert.deepEqual(cursor.read({...state,messages:[old,fresh]},true,true),[])
  const h=harness(async()=>doc('maya',1))
  h.player.update(state,[fresh]); await tick()
  assert.match(h.spoken[0],/^给 Maya 的 v1 草稿。\n/)
  assert.ok(h.spoken[0].endsWith(doc('maya',1).body))
  assert.equal(h.events[0].source,'explicit')
})

test('panel playback uses the fetched record, announces an old version, and omits a missing message ID',async()=>{
  const h=harness(()=>assert.fail('panel record was already fetched'))
  const message={...explicit('maya',1),id:undefined}
  h.player.playNow(state,message,doc('maya',1)); await tick()
  assert.deepEqual(h.spoken,['给 Maya 的 v1 草稿。\n'+doc('maya',1).body])
  assert.equal(h.events[0].source,'panel')
  assert.ok(!Object.hasOwn(h.events[0],'messageId'))
})

test('separate ready documents in one queue identify their own recipients and versions',async()=>{
  const h=harness(async reference=>doc(reference.taskId,reference.revision))
  h.player.update(state,[ready('maya',2),ready('leo',1)])
  await tick()
  assert.deepEqual(h.spoken,['给 Maya 的 v2 草稿。\n'+doc('maya',2).body,'给 Leo 的 v1 草稿。\n'+doc('leo',1).body])
})

test('same-version preview supersedes a pending read; unrelated asks and chat keep their order',async()=>{
  const delayed=Promise.withResolvers(), h=harness(()=>delayed.promise)
  h.player.update(state,[ready('maya',2)])
  const preview={id:'preview',taskId:'maya',revision:2,speechState:{approvalId:'card'}}
  const ask={id:'ask',speechState:{questionId:'question'}}
  const cards={...state,approvals:[{id:'card',taskId:'maya',revision:2}],questions:[{id:'question'}]}
  h.player.update(cards,[preview,ask,{id:'chat'}]); await tick()
  delayed.resolve(doc('maya',2)); await tick()
  assert.deepEqual(h.spoken,[])
  assert.deepEqual(h.ordinary,['preview','ask','chat'])
  assert.deepEqual(h.events.map(e=>[e.type,e.reason]),[['document.read.interrupted','superseded']])
  h.player.update(cards,[ready('maya',2),preview]); await tick()
  assert.deepEqual(h.spoken,[])
  assert.equal(h.ordinary.at(-1),'preview')
})

test('stop and revision updates cancel in-flight reads, even with a fetch that ignores its abort signal',async()=>{
  for(const invalidate of [p=>p.stop(),p=>p.update({...state,tasks:[{id:'maya',revision:3}]},[])]) {
    let fetchSignal
    const delayed=Promise.withResolvers(), h=harness((_ref,signal)=>{fetchSignal=signal;return delayed.promise})
    h.player.update(state,[ready('maya',2)])
    invalidate(h.player)
    assert.equal(fetchSignal.aborted,true)
    delayed.resolve(doc('maya',2)); await tick()
    assert.deepEqual(h.spoken,[])
    assert.deepEqual(h.events.map(e=>e.type),['document.read.interrupted'])
    assert.deepEqual(h.errors,[])
  }
})

test('missing or mismatched versions never fall back to the summary or another body',async()=>{
  for (const load of [async()=>doc('maya',1),async()=>{throw Object.assign(Error('missing'),{status:404})}]) {
    const h=harness(load)
    h.player.update(state,[ready('maya',2)]); await tick()
    assert.deepEqual(h.spoken,[])
    assert.deepEqual(h.events.map(e=>[e.type,e.reason]),[['document.read.failed','missing']])
    assert.match(h.errors[0],/此版本正文暂不可用/)
  }
})

test('a document reference conflicting with the message evidence cannot be read, even on an explicit request',async()=>{
  const h=harness(()=>assert.fail('conflicting reference was fetched'))
  h.player.update(state,[{...explicit('maya',1),taskId:'leo',revision:1}])
  await tick()
  assert.deepEqual(h.spoken,[])
  assert.deepEqual(h.errors,[])
})

test('TTS chunks preserve spaces and paragraph breaks across request boundaries',()=>{
  const body='Maya，你好：\n\n'+'周五评审。'.repeat(30)+'\n\n  Please review this draft.  \n\n谢谢！'
  assert.ok(speechParts(body).length>1)
  assert.equal(speechParts(body).join(''),body)
})
