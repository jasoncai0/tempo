import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReplyCursor, approvalAvailability } from '../public/ui-state.js'

function reply(id, text, extra = {}) {
  return { id, role: 'assistant', text, ...extra }
}

test('history and duplicate snapshots stay silent when voice reconnects', () => {
  const cursor = createReplyCursor()
  const read=(messages, enabled)=>cursor.read({messages,tasks:[]},enabled)
  const old = reply('a', '历史回复')
  assert.deepEqual(read([old], true), [])
  const fresh = reply('b', '正在整理')
  assert.deepEqual(read([old, fresh], true), [fresh])
  assert.deepEqual(read([old, fresh], true), [])
  const offline = reply('c', '断线期间的消息')
  assert.deepEqual(read([old, fresh, offline], false), [])
  cursor.reset()
  assert.deepEqual(read([old, fresh, offline, reply('d', '重连前')], true), [])
})

test('only current speakable replies can enter the speech queue', () => {
  const cursor = createReplyCursor()
  cursor.read({messages:[],tasks:[]},false)
  const latest = reply('latest', '给 Leo 的新稿就绪', {taskId:'t', revision:3})
  const messages = [
    {id:'user',role:'user',text:'先别发'},
    reply('stale', '给 Maya 的初稿就绪', {taskId:'t',revision:1}),
    reply('silent', '内部状态', {speak:false}), latest
  ]
  assert.deepEqual(cursor.read({messages,tasks:[{id:'t',revision:3}]},true), [latest])
})

test('frozen preview is immediately blocked by a local draft and invalidated on revision changes', () => {
  const state = {guarded:false,tasks:[{id:'t',revision:1,status:'awaiting_approval'}],
    approvals:[{id:'a',taskId:'t',revision:1}]}
  assert.equal(approvalAvailability(state, 'a', false, true), '')
  assert.ok(approvalAvailability(state, 'a', true, true))
  assert.ok(approvalAvailability({...state,guarded:true}, 'a', false, true))
  assert.ok(approvalAvailability(state, 'a', false, false))
  state.tasks[0].revision = 2
  assert.ok(approvalAvailability(state, 'a', false, true))
  state.approvals = []
  assert.ok(approvalAvailability(state, 'a', false, true))
})

test('an expired preview cannot be confirmed while waiting for the next state update', () => {
  const state={tasks:[{id:'t',revision:1,status:'awaiting_approval'}],
    approvals:[{id:'a',taskId:'t',revision:1,expiresAt:'2001-01-01T00:00:00Z'}]}
  assert.ok(approvalAvailability(state,'a',false,true))
})

test('playback cancels stale facts during synthesis and skips stale queued replies at the same revision', async () => {
  const { createSpeechPlayer }=await import('../public/ui-state.js')
  const calls=[], interruptions=[], jobs=[]
  const player=createSpeechPlayer({
    play:message=>{calls.push(message.id);const job=Promise.withResolvers();jobs.push(job);return job.promise},
    stop:()=>interruptions.push('stopped')
  })
  const task={id:'t',revision:2,status:'working',readCount:0}
  const state={tasks:[task],approvals:[{id:'approve'}],questions:[{id:'ask'}],history:[]}
  const progress=reply('progress','已读 0 份',{speechState:{tasks:[task]}})
  const approval=reply('approval','请确认 v2',{speechState:{approvalId:'approve'}})
  const question=reply('question','你指哪一封？',{speechState:{questionId:'ask'}})
  const chat=reply('chat','你好')
  player.update(state,[progress,approval,question,chat])
  assert.deepEqual(calls,['progress'])
  player.update({...state,tasks:[{...task,readCount:1}],approvals:[],questions:[]},[])
  assert.equal(interruptions.length,1)
  assert.deepEqual(calls,['progress','chat'])
  jobs[0].resolve()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,['progress','chat'])
  jobs[1].resolve()
  await new Promise(resolve=>setImmediate(resolve))
  player.stop()
})

test('a superseded frozen approval stays silent even if the task revision has not changed', async () => {
  const { speechIsCurrent }=await import('../public/ui-state.js')
  const t={id:'t',revision:3,status:'awaiting_approval',readCount:2}
  const message=reply('m','请确认发送',{taskId:'t',revision:3,speechState:{tasks:[t],approvalId:'old'}})
  assert.equal(speechIsCurrent(message,{tasks:[t],approvals:[{id:'new'}]}),false)
  assert.equal(speechIsCurrent(message,{tasks:[t],approvals:[{id:'old'}]}),true)
  assert.equal(speechIsCurrent(reply('h','历史草稿',{speechState:{tasks:[{id:'h',revision:1,status:'draft'}]}}),
    {tasks:[],history:[{id:'h',revision:1,status:'draft'}]}),true)
})

test('reading a numbered directory stops as soon as one listed preview or question is no longer current',async()=>{
  const {createSpeechPlayer,speechIsCurrent}=await import('../public/ui-state.js')
  const until=Promise.withResolvers(), stopped=[]
  const directory=reply('directory','第一项和第二项',{speechState:{cardChoices:[{approvalId:'a'},{questionId:'q'}]}})
  const state={tasks:[],approvals:[{id:'a',expiresAt:new Date(Date.now()+60000).toISOString()}],questions:[{id:'q'}]}
  const player=createSpeechPlayer({play:()=>until.promise,stop:()=>stopped.push('directory')})
  assert.equal(speechIsCurrent(directory,state),true)
  player.update(state,[directory])
  player.update({...state,questions:[]},[])
  assert.deepEqual(stopped,['directory'])
  assert.equal(speechIsCurrent(directory,{...state,approvals:[{id:'a',expiresAt:new Date(0).toISOString()}]}),false)
  until.resolve()
})

test('retrying a voice message after a lost reply retains the input epoch of its first submission',async()=>{
  const {createVoiceSubmitter}=await import('../public/ui-state.js')
  let epoch=7,attempt=0
  const submit=createVoiceSubmitter(()=>epoch,async()=>{
    if(++attempt===1)throw Error('连接中断')
    return 'approval'
  })
  const message={id:'turn-1'}
  await assert.rejects(submit(message),/连接中断/)
  epoch++
  assert.deepEqual(await submit(message),{epoch:7,approvalId:'approval'})
  assert.deepEqual(await submit({id:'turn-2'}),{epoch:8,approvalId:'approval'})
})
