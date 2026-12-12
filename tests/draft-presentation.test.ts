import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as wait} from 'node:timers/promises'
import {createEngine} from '../server/engine.ts'
import {createDemoHttp} from '../server/http.ts'

function fixture(t:TestContext) {
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,delayMs:1})
  const state=()=>engine.snapshot()
  const say=(text:string,fields:object={})=>engine.submit({id:randomUUID(),text,...fields})
  async function settled(){
    for(let i=0;i<100 && state().tasks.some(t=>['queued','working'].includes(t.status));i++)await wait(5)
    assert.ok(state().tasks.every(t=>!['queued','working'].includes(t.status)))
    return state()
  }
  t.after(()=>{engine.close();db.close()})
  return {db,engine,state,say,settled}
}
async function http(t:TestContext,engine:ReturnType<typeof createEngine>){
  const app=createDemoHttp({engine,handleVoice:async()=>false})
  await new Promise<void>(resolve=>app.server.listen(0,'127.0.0.1',resolve))
  t.after(()=>app.close())
  const {port}=app.server.address() as {port:number}
  return (path:string,data?:object)=>fetch('http://127.0.0.1:'+port+path,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:{})
}
const makeMaya='给 Maya 写一封邮件，正文是会议改到周五下午三点。'

test('ready bubbles and the read-only endpoint bind each historical recipient and exact saved body',async t=>{
  const h=fixture(t),request=await http(t,h.engine)
  await h.say(makeMaya)
  const first=(await h.settled()).tasks[0]
  await h.say('把给 Maya 的草稿改给 Leo')
  const next=(await h.settled()).tasks[0]
  assert.equal(next.recipient,'Leo')
  await h.say('给 Maya 写一封邮件，正文是带上雨伞。')
  const state=await h.settled(), ids=state.tasks.map(t=>t.id)
  for(const task of [first,next]){
    const message=state.messages.find(m=>m.kind==='draft.ready'&&m.taskId===task.id&&m.revision===task.revision)
    assert.ok(message,'ready message stored for this task and revision')
    assert.equal(message.presentationVersion,1)
    assert.deepEqual(message.document,{type:'draftVersion',taskId:task.id,revision:task.revision})
    assert.deepEqual(message.speech,{type:'documentBody'})
    assert.deepEqual(message.display,[{type:'text',value:`给 ${task.recipient} 的`},{type:'documentLink',label:'《邮件》'},{type:'text',value:`草稿已就绪（v${task.revision}）。`}])
    assert.equal(message.text,message.display.map((n:any)=>n.value??n.label).join(''))
    const data=JSON.parse(String(h.db.prepare("SELECT data FROM viki_records WHERE kind='message' AND id=?").get(message.id)!.data))
    assert.deepEqual(data.document,message.document)
    const res=await request(`/api/drafts/${encodeURIComponent(task.id)}/versions/${task.revision}`)
    assert.equal(res.status,200)
    assert.deepEqual(await res.json(),{document:{taskId:task.id,recipient:task.recipient,recipientEmail:task.recipientEmail,revision:task.revision,subject:task.subject,body:task.body,latestRevision:2}})
  }
  const path=`/api/drafts/${first.id}/versions/`
  assert.equal((await request(path+'99')).status,404)
  assert.equal((await request(path+'1',{})).status,405)
  for(const invalid of ['0','-1','1e0','1.5','9007199254740992'])assert.equal((await request(path+invalid)).status,400)
  assert.equal(h.state().focusTaskId,ids[1]);assert.equal(h.state().sequence,state.sequence)
  assert.deepEqual(h.state().sent,[]);assert.deepEqual(h.state().approvals,[])
})

test('history gains a link only for the matching committed step, text, and saved version beyond the trace window',async t=>{
  const h=fixture(t)
  await h.say(makeMaya)
  const task=(await h.settled()).tasks[0]
  const ready=h.state().messages.find(m=>m.stepId && m.text.includes('草稿已就绪'))!
  const {kind,presentationVersion,document,display,speech,...legacy}=ready
  const save=h.db.prepare('INSERT OR REPLACE INTO viki_records VALUES(?,?,?)')
  save.run('message',ready.id,JSON.stringify(legacy))
  for(const fields of [{id:'wrong-step',stepId:'wrong'}, {id:'ordinary',text:'正在准备邮件。'}, {id:'wrong-turn',turnId:'different'}, {id:'user-lookalike',role:'user'}]){
    save.run('message',fields.id,JSON.stringify({...legacy,...fields}))
  }
  const append=h.db.prepare('INSERT INTO viki_events(data) VALUES(?)')
  for(let i=0;i<355;i++)append.run('{"type":"other"}')
  const state=h.state()
  assert.equal(state.messages.find(m=>m.id===ready.id)?.document?.revision,1)
  for(const id of ['ordinary','wrong-step','wrong-turn','user-lookalike'])assert.equal(state.messages.find(m=>m.id===id)?.document,undefined)
  h.db.prepare("DELETE FROM viki_records WHERE kind='version' AND id=?").run(task.id+'@1')
  const missing=h.state().messages.find(m=>m.id===ready.id)!
  assert.equal(missing.document,undefined);assert.equal(missing.text,legacy.text)
})

test('typed and spoken requests read a pinned version even after changing its recipient; an unknown version stays unavailable',async t=>{
  const h=fixture(t)
  await h.say(makeMaya)
  const maya=(await h.settled()).tasks[0]
  await h.say('把给 Maya 的草稿改给 Leo');await h.settled()
  for(const fields of [{},{segmentIds:['voice'],rawText:'读一下给玛雅的 v1 草稿'}]){
    await h.say('读一下给玛雅的 v1 草稿',fields)
    const msg=h.state().messages.at(-1)!
    assert.equal(msg.kind,'draft.read');assert.deepEqual(msg.document,{type:'draftVersion',taskId:maya.id,revision:1})
    assert.deepEqual(msg.speech,{type:'documentBody',explicit:true});assert.doesNotMatch(msg.text,/会议改到/)
  }
  await h.say('读一下给 Maya 的 v99 草稿')
  assert.deepEqual(h.state().questions,[]);assert.match(h.state().messages.at(-1)!.text,/暂不可用/)
  assert.equal(h.state().messages.at(-1)!.document,undefined)
  assert.deepEqual(h.state().approvals,[]);assert.deepEqual(h.state().sent,[])
})

test('an empty draft library has no unresolved read card or implicit reference to the sample',async t=>{
  const h=fixture(t)
  await h.say('读一下草稿')
  assert.deepEqual(h.state().questions,[]);assert.match(h.state().messages.at(-1)!.text,/没有.*草稿/)
  assert.equal(h.state().messages.at(-1)!.document,undefined)
})

test('a read clarification freezes both choices, survives later editing, and never consumes a send preview',async t=>{
  const h=fixture(t)
  await h.say(makeMaya);await h.settled();await h.say('给 Maya 写一封 Atlas 项目周报');await h.settled()
  const [first,second]=h.state().tasks
  await h.engine.act({type:'requestSend',taskId:second.id})
  const initial=h.state(), approval=initial.approvals[0]
  await h.say('读一下给 Maya 的 v1 草稿',{segmentIds:['voice'],approvalId:approval.id})
  const q=h.state().questions.find(q=>q.kind==='draftRead')!
  assert.ok(q);assert.deepEqual(q.choices.map(c=>[c.id,c.revision]),[[first.id,1],[second.id,1]])
  await h.engine.act({type:'focus',taskId:first.id});await h.say('正文改成会议取消。');await h.settled()
  await h.say('第一项',{questionId:q.id,segmentIds:['voice-answer']})
  const after=h.state(),msg=after.messages.at(-1)!
  assert.deepEqual(msg.document,{type:'draftVersion',taskId:first.id,revision:1});assert.equal(msg.kind,'draft.read')
  assert.equal(after.approvals[0].id,approval.id);assert.deepEqual(after.sent,[])
  await h.say('读一下草稿');assert.equal(h.state().questions.at(-1)?.kind,'draftRead')
})

test('document audit accepts bounded metadata and rejects mismatched message bindings',async t=>{
  const h=fixture(t),request=await http(t,h.engine)
  await h.say(makeMaya);const state=await h.settled()
  const task=state.tasks[0], ready=state.messages.find(m=>m.stepId&&m.text.includes('草稿已就绪'))!
  const audit={at:Date.now(),taskId:task.id,revision:1,messageId:ready.id,source:'auto'}
  for(const type of ['document.opened','document.read.started','document.read.completed','document.read.interrupted','document.read.failed']){
    const res=await request('/api/trace',{...audit,type,body:'private'})
    assert.equal(res.status,200)
    const event=h.state().trace.at(-1)!
    assert.deepEqual([event.type,event.messageId,event.taskId,event.revision,event.source],[type,ready.id,task.id,1,'auto'])
    assert.equal(event.body,undefined)
  }
  for(const fields of [{revision:2},{messageId:'unknown'},{source:'fake'},{revision:'1'},{taskId:''},{type:'document.forged'}]){
    assert.equal((await request('/api/trace',{...audit,type:'document.opened',...fields})).status,400)
  }
  assert.deepEqual(h.state().sent,[])
})

test('a pause in a spoken draft request preserves the historical recipient and revision',async()=>{
  const {readDraftRequest}=await import('../server/draft-presentation.ts')
  assert.deepEqual(readDraftRequest('请帮我朗读一下，给玛雅的第一版邮件草稿。'),{target:'maya',revision:1})
  assert.deepEqual(readDraftRequest('请帮我朗读一下：给 Maya的第一版邮件草稿。'),{target:'maya',revision:1})
})
