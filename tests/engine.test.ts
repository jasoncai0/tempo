import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createEngine } from '../server/engine.ts'

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:')
  const open = () => createEngine({db, delayMs: 2, ...options})
  let engine = open()
  t.after(() => { engine.close(); db.close() })
  return {
    get engine() { return engine },
    restart() { engine.close(); engine = open() },
    state: () => engine.snapshot(),
    say: (text, id = randomUUID()) => engine.submit({id, text}),
    action: (type, fields = {}) => engine.act({type, ...fields}),
    async until(pred) {
      const end = Date.now() + 4000
      while (!pred(engine.snapshot()) && Date.now() < end) await sleep(3)
      const s = engine.snapshot()
      assert.ok(pred(s), JSON.stringify({tasks:s.tasks.map(x=>[x.status,x.subject]),questions:s.questions,messages:s.messages.slice(-2)}))
      return s
    },
    async draft(recipient = 'Maya', subject = '进展邮件') {
      const previous = engine.snapshot().tasks.length
      let basis='，请使用示例项目资料。'
      if (subject.includes('邀请')) basis='，正文写：邀请你周五参加评审。'
      if (subject.includes('Orion')) basis='，正文写：Orion 已完成接口验收。'
      await this.say('另外给 ' + recipient + ' 写一封' + subject + basis)
      const s = await this.until(s => s.tasks.length > previous && s.tasks[s.tasks.length-1].status === 'draft')
      return s.tasks[s.tasks.length-1]
    },
    async request(taskId) {
      await this.action('requestSend',{taskId})
      return engine.snapshot().approvals.find(x => x.taskId === taskId)
    },
  }
}

test('B01 / B02 / B03: progress counts completed reads; edits invalidate approval; receipt exactly matches last preview', async t => {
  const h = setup(t, {delayMs:12})
  await h.say('看看这周的示例项目资料，给 Maya 起草一封进展邮件。','turn1')
  await h.say('看看这周的示例项目资料，给 Maya 起草一封进展邮件。','turn1')
  await h.say('查完没？')
  assert.match(h.state().messages.at(-1).text,/0 份|0\/|尚未/)
  const original = (await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(h.state().tasks.length,1)
  assert.match(original.body,/周一.*登录改版/s)
  assert.match(original.body,/翻译审校可能推迟两天/)
  const old = await h.request(original.id)
  await Promise.all([h.say('改给 Leo'), h.say('只写风险')])
  await assert.rejects(async ()=>h.action('approve',{approvalId:old.id}))
  const revised = (await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(revised.id,original.id); assert.equal(revised.revision,3)
  assert.equal(revised.recipient,'Leo'); assert.doesNotMatch(revised.body,/Maya|登录改版/)
  assert.match(revised.body,/翻译审校可能推迟两天/)
  await h.say('发出去')
  const latest = h.state().approvals[0]
  assert.equal(h.state().sent.length,0)
  await Promise.all([h.action('approve',{approvalId:latest.id}), h.action('approve',{approvalId:latest.id})])
  const sent = (await h.until(s=>s.tasks[0].status==='sent')).sent
  assert.equal(sent.length,1)
  for (const k of ['recipient','recipientEmail','subject','body','revision']) assert.equal(sent[0][k],latest[k])
  assert.ok(sent[0].receiptId)
})

test('B04 / B06: refusal, close, expiry and explicit mock failure never deliver mail', async t => {
  let now = Date.now()
  const h = setup(t,{now:()=>now})
  const task=await h.draft()
  for (const action of ['reject','dismissApproval']) {
    const card = await h.request(task.id)
    await h.action(action,{approvalId:card.id})
    await assert.rejects(async ()=>h.action('approve',{approvalId:card.id}))
  }
  const expired=await h.request(task.id)
  now += 24*3600000
  await assert.rejects(async ()=>h.action('approve',{approvalId:expired.id}))
  const valid=await h.request(task.id)
  await h.action('simulateFailure')
  await h.action('approve',{approvalId:valid.id})
  await h.until(s=>s.tasks[0].status==='failed')
  assert.equal(h.state().sent.length,0)
  assert.match(h.state().messages.at(-1).text,/失败|拒绝/)
})

test('B05 / B08 / B12 / B16: question binds exact candidate, focus survives notifications and memory is scoped', async t => {
  const h=setup(t)
  const maya=await h.draft(), leo=await h.draft('Leo','邀请')
  await h.say('Maya 和 Leo 的邮件都准备好了吗？')
  await h.say('发出去')
  const q=h.state().questions[0]
  assert.equal(q.choices.length,2); assert.equal(h.state().approvals.length,0)
  await h.say('第一封')
  assert.equal(h.state().approvals[0].taskId,maya.id)
  assert.equal(h.state().sent.length,0)
  await h.say('别发给小林')
  assert.equal(h.state().approvals.length,0)
  await h.say('上次我选了哪封？')
  assert.match(h.state().messages.at(-1).text,/Maya.*v1/i)
  await h.action('focus',{taskId:maya.id})
  await h.say('把这封缩短')
  await h.until(s=>s.tasks[0].status==='draft')
  assert.ok(h.state().tasks[0].body.length<maya.body.length)
  assert.equal(h.state().tasks[1].revision,leo.revision)
  await h.say('我是说给 Leo 的那封')
  assert.equal(h.state().focusTaskId,leo.id)
  await h.say('另给小林写一封周报，请使用示例项目资料')
  const contact=h.state().questions.find(q=>q.kind==='contact')
  assert.equal(contact.choices.length,2)
  await h.action('choose',{questionId:contact.id,choiceId:contact.choices[1].id})
  assert.match(h.state().tasks.at(-1).recipient,/晓琳/)
  assert.equal(h.state().sent.length,0)
})

test('B07 / B09: restart resumes reads; before handoff ask again, after acceptance restore original receipt', async t=>{
  const h=setup(t,{delayMs:15})
  await h.say('给 Maya 写周报，请使用示例项目资料')
  h.restart()
  const task=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  let card=await h.request(task.id)
  h.engine.disconnect()
  assert.equal(h.state().approvals.length,0)
  card=await h.request(task.id)
  await h.action('approve',{approvalId:card.id})
  h.restart()
  assert.equal(h.state().sent.length,0)
  const restored=h.state().approvals[0]
  assert.ok(restored); assert.notEqual(restored.id,card.id)
  await h.action('simulateLostReceipt')
  await h.action('approve',{approvalId:restored.id})
  await h.until(s=>s.tasks[0].status==='verifying' && s.sent.length===1)
  h.restart()
  const s=await h.until(s=>s.tasks[0].status==='sent')
  assert.equal(s.sent.length,1)
  assert.equal(s.sent[0].operationId,restored.operationId)
})

test('B09 / B13: draft guard or submitted but unresolved speech blocks approval without deferring the click', async t=>{
  let release
  const h=setup(t,{decide:async ({kind})=>kind==='route'?await new Promise(r=>{release=r}):null})
  const task=await h.draft(), card=await h.request(task.id)
  await h.action('guard',{active:true,connectionId:'a'})
  await assert.rejects(async ()=>h.action('approve',{approvalId:card.id}))
  await h.action('guard',{active:false,connectionId:'a'})
  const turn=h.say('稍微说点别的')
  await assert.rejects(async ()=>h.action('approve',{approvalId:card.id}))
  await h.until(()=>!!release)
  release({intent:'chat',reply:'你好！'})
  await turn
  assert.equal(h.state().sent.length,0)
})

test('B10 / B15 / B16: global chat preserves focus; explicit current style, summary and forgotten preferences survive restart', async t=>{
  const h=setup(t,{contextBudget:240})
  await h.say('以后邮件都简短些')
  const mem=h.state().memories.find(m=>m.kind==='preference')
  assert.ok(mem)
  h.restart()
  const task=await h.draft()
  await h.say('这封要详细些')
  await h.until(s=>s.tasks[0].status==='draft')
  assert.ok(h.state().tasks[0].body.length>task.body.length)
  const card=await h.request(task.id)
  for(let i=0;i<12;i++) await h.say('你能帮我做些什么？')
  assert.equal(h.state().focusTaskId,task.id)
  assert.equal(h.state().approvals[0].id,card.id)
  assert.equal(h.state().tasks.length,1)
  assert.ok(h.state().trace.some(e=>e.type==='context.compacted'))
  await h.action('editMemory',{memoryId:mem.id,text:'以后邮件详细些'})
  assert.ok(h.state().memories.some(m=>m.id===mem.id&&m.revision===2))
  await h.action('forget',{memoryId:mem.id})
  h.restart()
  assert.ok(!h.state().memories.some(m=>m.id===mem.id))
  assert.equal(h.state().sent.length,0)
})

test('B11: source version is read-only; missing source facts never revise the target', async t=>{
  let now=Date.now()-86400000
  const h=setup(t,{now:()=>now})
  const source=await h.draft('Leo','项目周报')
  now+=86400000
  const original=await h.draft()
  assert.equal(h.state().history.length,0)
  await h.say('把昨天给 Leo 那封里的延期风险也加进去')
  const revised=(await h.until(s=>s.tasks.find(t=>t.id===original.id).revision===2 && s.tasks.find(t=>t.id===original.id).status==='draft')).tasks.find(t=>t.id===original.id)
  assert.match(revised.body,/翻译审校可能推迟两天/)
  assert.ok(revised.sourceRefs.some(r=>r.id===source.id && r.revision===source.revision))
  assert.deepEqual(h.state().tasks.find(t=>t.id===source.id),source)
  await h.say('把昨天给 Leo 那封里的预算金额也加进去')
  assert.equal(h.state().tasks.find(t=>t.id===original.id).revision,revised.revision)
  assert.match(h.state().messages.at(-1).text,/找不到|没有/)
  assert.equal(original.id,revised.id)
})

test('legacy mock history and memory are removed from an existing database', t=>{
  const db=new DatabaseSync(':memory:')
  const initial=createEngine({db,delayMs:2})
  initial.close()
  const put=db.prepare('INSERT OR REPLACE INTO viki_records(kind,id,data) VALUES(?,?,?)')
  put.run('history','example-leo',JSON.stringify({id:'example-leo',example:1,recipient:'Leo',subject:'Atlas 周报',body:'旧演示数据',createdAt:new Date().toISOString()}))
  put.run('memory','example-qa',JSON.stringify({id:'example-qa',example:1,kind:'clarification',text:'示例问答：选了 Atlas 周报',createdAt:new Date().toISOString()}))
  db.prepare('INSERT INTO viki_events(data) VALUES(?)').run(JSON.stringify({type:'session.created',text:'已建立全局对话，载入示例资料。',createdAt:new Date().toISOString()}))
  const engine=createEngine({db,delayMs:2})
  t.after(()=>{engine.close();db.close()})
  const state=engine.snapshot()
  assert.equal(state.history.length,0)
  assert.ok(!state.memories.some((item:any)=>item.example))
  assert.ok(!state.trace.some((item:any)=>item.type==='session.created'))
})

test('B11: multiple historic sources ask only for source; changing focus during question keeps intended target', async t=>{
  let now=Date.now()-86400000
  const h=setup(t,{now:()=>now})
  const a=await h.draft('Leo','项目周报'), b=await h.draft('Leo','项目复盘')
  now+=86400000
  const maya=await h.draft()
  await h.say('把昨天给 Leo 那封里的延期风险也加进去')
  const q=h.state().questions[0]
  assert.ok(q.choices.some(c=>c.id===a.id) && q.choices.some(c=>c.id===b.id))
  await h.action('focus',{taskId:b.id})
  await h.action('choose',{questionId:q.id,choiceId:a.id})
  const s=await h.until(s=>s.tasks.find(t=>t.id===maya.id).revision===2)
  assert.equal(s.tasks.find(t=>t.id===a.id).revision,1)
  assert.equal(s.tasks.find(t=>t.id===b.id).revision,1)
})

test('B09: an unavailable receipt query stays unknown, reconciling cannot dispatch a second copy',async t=>{
  const h=setup(t,{delayMs:6})
  const task=await h.draft(), a=await h.request(task.id)
  await h.action('simulateLookupUnavailable',{active:true})
  await h.action('approve',{approvalId:a.id})
  let s=await h.until(s=>s.tasks[0].status==='verifying')
  assert.equal(s.sent.length,1)
  assert.doesNotMatch(s.messages.at(-1).text,/已发送/)
  h.restart()
  assert.equal(h.state().tasks[0].status,'verifying')
  await h.action('simulateLookupUnavailable',{active:false})
  await h.action('reconcile')
  s=await h.until(s=>s.tasks[0].status==='sent')
  assert.equal(s.sent.length,1)
  assert.equal(s.sent[0].operationId,a.operationId)
})

test('B09: a revision arriving after dispatch preserves the original receipt and creates a rebound draft',async t=>{
  const h=setup(t,{delayMs:12})
  const original=await h.draft(), a=await h.request(original.id)
  await h.action('approve',{approvalId:a.id})
  await h.say('改给 Leo')
  const s=await h.until(s=>s.tasks.length===2&&s.tasks[1].status==='draft')
  assert.equal(s.tasks[0].status,'sent')
  assert.equal(s.sent.length,1);assert.equal(s.sent[0].recipient,'Maya')
  assert.equal(s.tasks[1].recipient,'Leo');assert.equal(s.approvals.length,0)
})

test('late model composition of v1 cannot overwrite v2; a prohibited step is rejected after bounded retries',async t=>{
  let finish
  let phase='compose'
  const h=setup(t,{decide:async ({kind,input})=>{
    if(kind==='compose' && !finish && phase==='compose') return await new Promise(r=>{finish=r})
    if(kind==='step' && phase==='invalid')return {action:'send_mail'}
    return null
  }})
  await h.say('给 Maya 写项目周报，请使用示例项目资料')
  await h.until(()=>!!finish)
  await h.say('改给 Leo，只写风险')
  finish({body:'Maya，旧版本的结果。'})
  const s=await h.until(s=>s.tasks[0].status==='draft')
  assert.equal(s.tasks[0].recipient,'Leo')
  assert.doesNotMatch(s.tasks[0].body,/登录改版|Maya/)
  assert.ok(s.trace.some(e=>e.type==='observation.stale'))
  phase='invalid'
  await h.say('另外给 Maya 写项目邀请，请使用示例项目资料，邀请她周五参加评审。')
  const stopped=await h.until(s=>s.tasks[1].status==='failed')
  assert.equal(stopped.sent.length,0)
  assert.equal(stopped.trace.filter(e=>e.type==='step.rejected').length,2)
})

test('B08: final raw negation blocks an unsafe corrected transcript and never leaves permission pending',async t=>{
  const h=setup(t)
  const draft=await h.draft()
  const a=await h.request(draft.id)
  await h.engine.submit({id:'negated-final',text:'发出去',rawText:'先别发出去',segmentIds:['voice-8']})
  assert.equal(h.state().approvals.length,0)
  await assert.rejects(async()=>h.action('approve',{approvalId:a.id}))
  assert.equal(h.state().sent.length,0)
})

test('B12: background completion never steals focus; explicit retarget directs subsequent edits to the named draft',async t=>{
  const h=setup(t,{delayMs:8})
  const maya=await h.draft()
  await h.say('另外给 Leo 写周报，请使用示例项目资料')
  await h.action('focus',{taskId:maya.id})
  await h.until(s=>s.tasks[1].status==='draft')
  await h.say('把这封缩短')
  await h.until(s=>s.tasks[0].status==='draft')
  await h.say('我是说给 Leo 的那封')
  await h.say('这封也简短些')
  const s=await h.until(s=>s.tasks[1].status==='draft'&&s.tasks[1].revision===2)
  assert.equal(s.focusTaskId,s.tasks[1].id)
  assert.equal(s.tasks[1].style,'short')
})

test('B16: an explicit project alias resolves the matching report across reconnects; deletion restores ambiguity',async t=>{
  const h=setup(t)
  const atlas=await h.draft('Maya','Atlas 项目周报')
  const other=await h.draft('Leo','Orion 项目周报')
  assert.match(atlas.subject,/Atlas/)
  assert.match(other.subject,/Orion/)
  await h.say('以后我说项目周报，就是指 Atlas 项目的周报')
  h.restart()
  await h.say('看看项目周报')
  assert.equal(h.state().focusTaskId,atlas.id)
  const convention=h.state().memories.find(m=>m.kind==='convention')
  await h.action('forget',{memoryId:convention.id})
  await h.say('看看项目周报')
  assert.ok(h.state().questions.some(q=>q.choices.length===2))
  assert.equal(h.state().sent.length,0)
})

test('B16: a new question resolves 第一封 using its current ordering; preferences never authorize',async t=>{
  const h=setup(t)
  const maya=await h.draft(), leo=await h.draft('Leo','邀请')
  await h.say('Maya 和 Leo 的邮件都准备好了吗？')
  await h.say('发出去')
  let q=h.state().questions[0]
  await h.action('choose',{questionId:q.id,choiceId:leo.id})
  assert.equal(h.state().approvals[0].taskId,leo.id)
  await h.action('reject',{approvalId:h.state().approvals[0].id})
  h.restart()
  await h.say('之前我选了哪封')
  assert.match(h.state().messages.at(-1).text,/Leo.*v1/)
  await h.say('Maya 和 Leo 的邮件都准备好了吗？')
  await h.say('发出去')
  q=h.state().questions[0]
  await h.engine.submit({id:'new-answer',text:'第一封',questionId:q.id})
  assert.equal(h.state().approvals[0].taskId,maya.id)
  assert.equal(h.state().sent.length,0)
})

test('voice trace shares the global sequence and keeps client and receive times independently',t=>{
  const h=setup(t)
  const sequence=h.state().sequence
  h.engine.recordVoice({type:'voice.interrupted',text:'本机已停止播报',at:'2026-12-10T08:04:03.000Z',id:'speech-1',segmentIds:['s1']})
  const entry=h.state().trace.at(-1)
  assert.ok(entry.sequence>sequence)
  assert.equal(entry.observedAt,'2026-12-10T08:04:03.000Z')
  assert.ok(Date.parse(entry.createdAt)>Date.parse(entry.observedAt))
})

test('a negated send plus a concrete edit suspends the old preview and revises the same task',async t=>{
  const h=setup(t), task=await h.draft(), card=await h.request(task.id)
  await h.say('这封先别发给 Maya，改给 Leo，只写风险')
  assert.equal(h.state().approvals.length,0)
  await assert.rejects(async()=>h.action('approve',{approvalId:card.id}))
  const s=await h.until(s=>s.tasks[0].revision===2 && s.tasks[0].status==='draft')
  assert.equal(s.tasks[0].recipient,'Leo')
  assert.match(s.tasks[0].body,/两天/);assert.doesNotMatch(s.tasks[0].body,/登录改版/)
  assert.equal(s.sent.length,0)
})

test('negative memory requests and missing cancellation targets never create or claim a successful change',async t=>{
  const h=setup(t)
  await h.say('以后别再记住我喜欢简短的邮件')
  await h.say('不要记住这封邮件的要求')
  assert.equal(h.state().memories.filter(m=>!m.example).length,0)
  await h.say('取消那个邮件任务')
  assert.doesNotMatch(h.state().messages.at(-1).text,/已取消|已停止/)
  assert.match(h.state().messages.at(-1).text,/没有|没找到|哪/)
})

test('model-backed routing creates drafts for new wording, sees source versions, and cannot bypass tools in chat',async t=>{
  const h=setup(t,{decide:async({kind,input})=>{
    if(kind==='replyReview')return {safe:false,reason:'本轮聊天没有执行发送',reply:'我还没有发送邮件。'}
    if(kind==='route')return input.text==='替我跟合作方同步本周状况，请使用示例项目资料'?{intent:'new',recipient:'Maya',subject:'合作方同步',requirement:input.text}:{intent:'chat',reply:'我已经把邮件发给 Maya 了。'}
    if(kind==='step')return {action:input.allowed[0],sourceId:input.availableSourceIds[0]}
    if(kind==='compose')return {body:'Maya，你好！\n'+input.evidence.join('')+'\n合作事项供你参考。'}
  }})
  await h.say('替我跟合作方同步本周状况，请使用示例项目资料')
  let s=await h.until(s=>s.tasks[0].status==='draft')
  assert.match(s.tasks[0].body,/合作事项供你参考/)
  await h.say('你觉得天晴了吗')
  s=h.state()
  assert.doesNotMatch(s.messages.at(-1).text,/发给 Maya/)
  assert.equal(s.approvals.length,0)
  assert.equal(s.sent.length,0)
})

test('Mandarin contact aliases canonicalize for drafting, steering and explicit focus; homophones still ask',async t=>{
  const h=setup(t)
  await h.say('给玛雅写封周报，请使用示例项目资料')
  const maya=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(maya.recipient,'Maya')
  await h.say('改给利奥，只写风险')
  const leo=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(leo.recipient,'Leo')
  assert.equal(leo.recipientEmail,'leo@example.test')
  await h.say('给玛娅写一封邀请，正文写：邀请你周五参加评审。')
  await h.say('看看给利奥的那封')
  assert.equal(h.state().focusTaskId,leo.id)
  assert.equal(h.state().questions.length,0)
})

test('a send request arriving while another is submitting finishes its own turn and releases future approvals',async t=>{
  const h=setup(t,{delayMs:12})
  const task=await h.draft(), card=await h.request(task.id)
  await h.action('approve',{approvalId:card.id})
  await h.say('发出去','duplicate-request')
  let s=h.state()
  assert.equal(s.messages.find(m=>m.id==='duplicate-request').delivery,'done')
  assert.equal(s.guarded,false)
  await h.until(s=>s.tasks[0].status==='sent')
  const other=await h.draft('Leo','邀请')
  const next=await h.request(other.id)
  await h.action('approve',{approvalId:next.id})
  s=await h.until(s=>s.tasks[1].status==='sent')
  assert.equal(s.sent.length,2)
})

test('malformed model fields finish the user turn without altering tasks or creating authority',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'compare',targets:'not-an-array'}:null})
  await h.draft()
  await h.say('依样画葫芦','untrusted-route')
  assert.equal(h.state().messages.find(m=>m.id==='untrusted-route').delivery,'done')
  assert.equal(h.state().guarded,false)
  assert.equal(h.state().approvals.length,0)
  assert.equal(h.state().sent.length,0)
})

test('a stop invalidates a pending recipient question as well as send cards',async t=>{
  const h=setup(t)
  await h.say('帮我写一封项目周报，请使用示例项目资料')
  const task=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  await h.action('requestSend',{taskId:task.id})
  const q=h.state().questions.find(q=>q.kind==='recipient')
  assert.ok(q)
  await h.say('先别发')
  assert.equal(h.state().tasks[0].status,'draft')
  assert.ok(!h.state().questions.some(x=>x.id===q.id))
  await assert.rejects(async()=>h.action('choose',{questionId:q.id,choiceId:q.choices[0].id}))
  assert.equal(h.state().approvals.length,0); assert.equal(h.state().sent.length,0)
})

test('a named but absent cancellation target suspends pending delivery without cancelling a different draft',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'cancel',target:'Leo'}:null})
  const maya=await h.draft()
  await h.request(maya.id)
  await h.say('给 Leo 的那封作废')
  assert.equal(h.state().tasks[0].status,'draft')
  assert.equal(h.state().approvals.length,0)
  assert.equal(h.state().sent.length,0)
})

test('a progress email and an actual progress question follow different routes', async t=>{
  const h=setup(t)
  await h.say('给 Maya 写封项目进度邮件，请使用示例项目资料','draft-progress')
  await h.say('现在进度如何？','ask-progress')
  await h.say('把给 Maya 的进度邮件改给 Leo，只写风险','edit-progress')
  const state=h.state()
  assert.deepEqual(['draft-progress','ask-progress','edit-progress'].map(id=>state.messages.find(m=>m.id===id).intent),['new','status','edit'])
  assert.equal(state.tasks.length,1)
  assert.equal(state.tasks[0].recipient,'Leo')
})

test('a habit question survives unrelated conversation until an explicit answer',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'chat',reply:'可以聊聊今天的天气。'}:null})
  await h.draft('Maya','项目周报')
  for(let i=0;i<3;i++)await h.say('只写风险')
  const question=h.state().questions.find(q=>q.kind==='habit')
  await h.say('明天天气怎么样')
  assert.ok(h.state().questions.some(q=>q.id===question.id))
  assert.equal(h.state().messages.at(-1).text,'可以聊聊今天的天气。')
  await h.say('好的')
  assert.ok(h.state().memories.some(m=>m.kind==='preference'&&m.text.includes('只看风险')))
})

test('a default for weekly reports does not change a progress email and survives restart',async t=>{
  const h=setup(t)
  await h.say('以后项目周报默认只看风险')
  const memory=h.state().memories.find(m=>m.kind==='preference')
  h.restart()
  const weekly=await h.draft('Maya','项目周报'), update=await h.draft('Leo','项目进展邮件')
  assert.equal(weekly.scope,'risk'); assert.ok(weekly.memoryRefs.some(m=>m.id===memory.id))
  assert.equal(update.scope,'all'); assert.ok(!update.memoryRefs.some(m=>m.id===memory.id))
  assert.match(update.body,/登录改版/)
})

test('repeating evidence never permits an invented fact or a receipt-free delivery claim',async t=>{
  const h=setup(t,{decide:async({kind,input})=>{
    if(kind==='compose') return {body:input.evidence.join('')+'该项目已经完成融资一千万元。'}
    if(kind==='replyReview') return {safe:false,reason:'本轮没有发送或回执',reply:'我还没有发送，也没有收到回执。'}
    if(kind==='route') return {intent:'chat',reply:'收件人已经收到邮件。'}
    return null
  }})
  const task=await h.draft()
  assert.match(task.body,/翻译审校可能推迟两天/)
  assert.doesNotMatch(task.body,/融资/)
  await h.say('刚才的结果怎样')
  assert.doesNotMatch(h.state().messages.at(-1).text,/收到邮件/)
  assert.equal(h.state().sent.length,0)
})

test('model reply review keeps a capability answer that mentions send confirmation, receipts or bounces',async t=>{
  let seen:any
  const answer='我可以帮你起草和修改邮件，也支持发送前确认、查看投递结果、回执和退信记录。'
  const h=setup(t,{decide:async({kind,input})=>{
    if(kind==='replyReview'){seen=input;return {safe:true,reason:'只是介绍能力，没有声称已执行操作'}}
    if(kind==='route')return {intent:'chat',reply:answer}
    return null
  }})
  await h.say('你平时怎么处理邮件？')
  const state=h.state()
  assert.equal(state.messages.at(-1).text,answer)
  assert.equal(state.trace.filter(e=>e.type==='chat.reply.filtered').length,0)
  assert.ok(seen,'模型回复应交给 replyReview 审查')
  assert.equal(seen.intent,'chat')
  assert.equal(seen.draft,answer)
})

test('model reply review rewrites a false delivery claim and records chat.reply.filtered',async t=>{
  let seen:any
  const h=setup(t,{decide:async({kind,input})=>{
    if(kind==='replyReview'){seen=input;return {safe:false,reason:'本轮仅为聊天，没有发送操作',reply:'我还没有发送这封邮件。'}}
    if(kind==='route')return {intent:'chat',reply:'我已经把邮件发给 Maya 了。'}
    return null
  }})
  await h.say('给我讲讲你刚做了什么。')
  const state=h.state()
  assert.equal(state.messages.at(-1).text,'我还没有发送这封邮件。')
  assert.equal(state.sent.length,0)
  assert.equal(state.approvals.length,0)
  const filtered=state.trace.find(e=>e.type==='chat.reply.filtered')
  assert.ok(filtered)
  assert.equal(filtered.turnId,state.messages.find(m=>m.role==='user').id)
  assert.equal(filtered.intent,'chat')
  assert.equal(filtered.original,'我已经把邮件发给 Maya 了。')
  assert.equal(filtered.reply,'我还没有发送这封邮件。')
  assert.match(filtered.reason,/没有发送|未发送|聊天/)
  assert.ok(seen)
})

test('an ambiguous recipient change immediately retires the old approval until the new address is resolved',async t=>{
  const h=setup(t), original=await h.draft(), old=await h.request(original.id)
  await h.say('改给小林，只写风险')
  const question=h.state().questions.find(q=>q.kind==='contact')
  assert.ok(question)
  await assert.rejects(async()=>h.action('approve',{approvalId:old.id}))
  await h.action('requestSend',{taskId:original.id})
  assert.equal(h.state().approvals.length,0)
  await h.action('choose',{questionId:question.id,choiceId:question.choices[1].id})
  const revised=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(revised.recipient,'晓琳');assert.equal(revised.scope,'risk')
  assert.equal(h.state().sent.length,0)
  const fresh=await h.request(revised.id)
  await h.action('approve',{approvalId:fresh.id})
  assert.equal((await h.until(s=>s.sent.length===1)).sent[0].recipientEmail,'xiaolin.z@example.test')
})

test('editing against an ambiguous historical source withdraws the target preview until the source is chosen',async t=>{
  let now=Date.now()-86400000
  const h=setup(t,{now:()=>now})
  await h.draft('Leo','周报');await h.draft('Leo','复盘');now+=86400000
  const target=await h.draft('Maya','进展邮件'), old=await h.request(target.id)
  await h.say('把昨天给 Leo 那封里的延期风险也加进去')
  const q=h.state().questions.find(q=>q.kind==='source')
  assert.ok(q)
  await assert.rejects(async()=>h.action('approve',{approvalId:old.id}))
  await h.action('requestSend',{taskId:target.id})
  assert.equal(h.state().approvals.length,0)
  await h.action('choose',{questionId:q.id,choiceId:q.choices[0].id})
  const s=await h.until(s=>s.tasks.find(t=>t.id===target.id).status==='draft')
  assert.equal(s.tasks.find(t=>t.id===target.id).revision,2);assert.equal(s.sent.length,0)
})

test('an ambiguous edit target suspends each possible preview until the choice is resolved',async t=>{
  const h=setup(t)
  const a=await h.draft(), b=await h.draft('Leo','邀请')
  const oldA=await h.request(a.id), oldB=await h.request(b.id)
  await h.say('Maya 和 Leo 的两封邮件都准备好了吗')
  await h.say('只写风险')
  const q=h.state().questions.find(q=>q.kind==='target')
  for(const card of [oldA,oldB]) await assert.rejects(async()=>h.action('approve',{approvalId:card.id}))
  await h.action('requestSend',{taskId:b.id}); assert.equal(h.state().approvals.length,0)
  await h.action('choose',{questionId:q.id,choiceId:a.id})
  await h.request(b.id)
  assert.equal(h.state().approvals[0].taskId,b.id)
  assert.equal(h.state().sent.length,0)
})

test('a model-inferred yes cannot confirm a habit during an unrelated utterance',async t=>{
  const h=setup(t,{decide:async({kind,input})=>kind==='route'?{intent:'choose',questionId:input.questions[0].id,choiceId:'yes'}:null})
  await h.draft('Maya','周报');for(let i=0;i<3;i++)await h.say('只写风险')
  const q=h.state().questions.find(q=>q.kind==='habit')
  await h.say('刚刚我没听清')
  assert.ok(h.state().questions.some(x=>x.id===q.id));assert.ok(!h.state().memories.some(m=>m.kind==='preference'))
  await h.say('不用')
  assert.ok(!h.state().questions.some(x=>x.id===q.id));assert.ok(!h.state().memories.some(m=>m.kind==='preference'))
})

test('an ambiguous revision after handoff preserves its receipt and waits on the new draft',async t=>{
  const h=setup(t,{delayMs:15}), original=await h.draft(), card=await h.request(original.id)
  await h.action('approve',{approvalId:card.id});await h.say('改给小林')
  const state=await h.until(s=>s.sent.length===1&&s.questions.some(q=>q.kind==='contact'))
  assert.equal(state.sent[0].recipient,'Maya');assert.equal(state.sent[0].operationId,card.operationId)
  const q=state.questions.find(q=>q.kind==='contact'), pending=state.tasks.find(t=>t.id===q.taskId)
  assert.notEqual(pending.id,original.id);assert.equal(pending.status,'awaiting_clarification')
  await h.say('改给 Leo')
  await assert.rejects(async()=>h.action('choose',{questionId:q.id,choiceId:q.choices[0].id}))
  const revised=(await h.until(s=>s.tasks[1].status==='draft')).tasks[1]
  assert.equal(revised.recipient,'Leo');assert.equal(h.state().sent.length,1);assert.equal(h.state().approvals.length,0)
})

test('semantic routing can complete an unfamiliar second clause after a known recipient edit',async t=>{
  const routes=[]
  const h=setup(t,{decide:async({kind,input})=>{
    if(kind==='route'){routes.push(input.text);return {intent:'edit',scope:'risk'}}
    return null
  }})
  await h.draft()
  const request='收件人换成 Leo，同时跟他聊聊那些可能耽误交付的事情就好。'
  await h.say(request)
  const s=await h.until(s=>s.tasks[0].status==='draft')
  assert.ok(routes.includes(request));assert.equal(s.tasks[0].recipient,'Leo');assert.equal(s.tasks[0].scope,'risk')
  assert.doesNotMatch(s.tasks[0].body,/登录改版/)
})

test('transient spoken reports identify the observed snapshot, question, approval or receipt stage',async t=>{
  const h=setup(t,{delayMs:12});await h.say('给 Maya 写一封周报，请使用示例项目资料')
  await h.say('现在进度如何')
  let s=h.state();const t0=s.tasks[0],fields=s.messages.at(-1).speechState.tasks[0]
  assert.deepEqual(fields,{id:t0.id,status:t0.status,revision:t0.revision,readCount:t0.readCount})
  await h.until(s=>s.tasks[0].status==='draft')
  const card=await h.request(t0.id);assert.equal(h.state().messages.at(-1).speechState.approvalId,card.id)
  await h.action('simulateLostReceipt');await h.action('approve',{approvalId:card.id})
  s=await h.until(s=>s.tasks[0].status==='verifying')
  assert.equal(s.messages.at(-1).speechState.tasks[0].status,'verifying')
  await h.say('另给小林写一封周报，请使用示例项目资料');s=h.state()
  assert.equal(s.messages.at(-1).speechState.questionId,s.questions.at(-1).id)
})

test('a compound recipient correction cannot reinterpret the new addressee as the old task',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'edit',target:'Leo',recipient:'Leo',scope:'risk'}:null})
  const olderLeo=await h.draft('Leo','邀请')
  const maya=await h.draft()
  await h.say('改给 Leo，只写风险')
  await h.until(s=>s.tasks.every(t=>t.status==='draft'))
  assert.equal(h.state().tasks.find(t=>t.id===olderLeo.id).revision,olderLeo.revision)
  const changed=h.state().tasks.find(t=>t.id===maya.id)
  assert.deepEqual([changed.recipient,changed.revision,changed.scope],['Leo',maya.revision+1,'risk'])
  assert.doesNotMatch(changed.body,/Maya|登录改版/)
})

test('explicit old labels resolve the edit source, and a shared label asks before updating either draft',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'edit',target:'Leo'}:null})
  const first=await h.draft('Maya','邀请'),second=await h.draft('Maya','进展邮件')
  const leo=await h.draft('Leo','邀请')
  await h.say('把给 Maya 的那封改给 Leo，只写风险')
  const choice=h.state().questions.find(q=>q.kind==='target')
  assert.deepEqual(new Set(choice.choices.map(c=>c.id)),new Set([first.id,second.id]))
  await h.action('choose',{questionId:choice.id,choiceId:second.id})
  await h.until(s=>s.tasks.every(t=>t.status==='draft'))
  assert.equal(h.state().tasks.find(t=>t.id===second.id).recipient,'Leo')
  assert.equal(h.state().tasks.find(t=>t.id===first.id).revision,first.revision)
  assert.equal(h.state().tasks.find(t=>t.id===leo.id).revision,leo.revision)
})

test('a dictated body replacement freezes exactly the new words and keeps the reviewed invoice version',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'edit',requirement:'整理发票并发给我的邮箱'}:null})
  await h.say('给 Maya 写封邮件，正文是发票已经整理好了。')
  const old=(await h.until(s=>s.tasks[0]?.status==='draft')).tasks[0],preview=await h.request(old.id)
  const body='借我一百块钱，谢谢。'
  await h.say('内容调整为：'+body,'loan-edit')
  assert.equal(h.state().approvals.length,0)
  const next=(await h.until(s=>s.tasks[0].status==='draft')).tasks[0]
  assert.equal(next.body,body);assert.equal(next.revision,old.revision+1)
  assert.deepEqual(next.contentSource.facts,[body]);assert.equal(next.contentSource.originTurnId,'loan-edit')
  assert.equal(h.engine.readDraftVersion(old.id,old.revision).body,old.body)
  assert.equal(h.engine.readDraftVersion(old.id,next.revision).body,body)
  await assert.rejects(async()=>h.action('approve',{approvalId:preview.id}))
  await h.say('内容调整为：'+body)
  assert.equal(h.state().tasks[0].revision,next.revision)
  assert.equal(h.state().sent.length,0)
})

test('choosing between two matching drafts preserves the edit turn and treats recipient and send words inside the new body literally',async t=>{
  const h=setup(t), first=await h.draft('Maya','邀请'), second=await h.draft('Maya','周报')
  const leo=await h.draft('Leo','邀请')
  const body='Leo 请给小林加一句提醒，明天再发送。'
  await h.say('把给 Maya 的那封邮件的正文换成：'+body,'choose-body')
  const q=h.state().questions.find(q=>q.kind==='target')
  assert.ok(q);assert.deepEqual(q.choices.map(c=>c.id),[first.id,second.id])
  await h.action('choose',{questionId:q.id,choiceId:second.id})
  const state=await h.until(s=>s.tasks.every(t=>t.status==='draft'))
  const next=state.tasks.find(t=>t.id===second.id)
  assert.equal(next.body,body);assert.equal(next.contentSource.originTurnId,'choose-body')
  assert.equal(next.recipient,'Maya');assert.deepEqual(next.sources,[]);assert.deepEqual(next.sourceRefs,[])
  assert.equal(state.tasks.find(t=>t.id===first.id).revision,first.revision)
  assert.equal(state.tasks.find(t=>t.id===leo.id).revision,leo.revision)
  assert.deepEqual(state.sent,[]);assert.deepEqual(state.approvals,[])
})

test('an empty body replacement or an edit without a concrete change never claims a new version',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'edit',requirement:'调整一下'}:null})
  const old=await h.draft()
  for(const raw of ['内容改为：','调整一下']){
    await h.say(raw)
    assert.equal(h.state().tasks[0].revision,old.revision,raw)
    assert.equal(h.state().tasks[0].body,old.body)
    assert.match(h.state().messages.at(-1).text,/请|想/)
  }
})

test('commands inside an explicit replacement remain ordinary text on the focused draft',async t=>{
  const h=setup(t),old=await h.draft()
  for(const [prefix,body] of [
    ['邮件正文改为：','明天不要发送报告。'],
    ['内容改为：','请给我发一封邮件。'],
    ['正文改为：','请帮忙加一句说明。'],
    ['把内容调整成','玛雅，请把附件发送给 Leo。'],
    ['帮我修改一下这封邮件，内容调整为：','周五见面。']
  ]){
    await h.say(prefix+body)
    const state=await h.until(s=>s.tasks.every(t=>t.status==='draft'))
    assert.equal(state.tasks.length,1)
    assert.equal(state.tasks[0].id,old.id);assert.equal(state.tasks[0].recipient,old.recipient)
    assert.equal(state.tasks[0].body,body)
    assert.deepEqual(state.approvals,[]);assert.deepEqual(state.sent,[])
  }
})

test('only the affirmative edit instruction can replace a body, including a body ending in a question',async t=>{
  const h=setup(t,{decide:async({kind})=>kind==='route'?{intent:'edit',recipient:'Leo'}:null})
  const old=await h.draft()
  for (const sentence of ['不要把正文调整为：取消会议。','如果我说正文改为：取消会议，会怎么样？','为什么没有把正文改为：取消会议？','我没有说把正文改成取消会议。']){
    await h.say(sentence)
    assert.equal(h.state().tasks[0].revision,old.revision,sentence)
    assert.equal(h.state().tasks[0].body,old.body)
  }
  await h.say('先别发，正文改为：你好吗？')
  assert.equal((await h.until(s=>s.tasks[0].status==='draft')).tasks[0].body,'你好吗？')
})

test('named and titled body edits cannot silently change another focused draft',async t=>{
  const h=setup(t), maya=await h.draft('Maya','周报'),leo=await h.draft('Leo','邀请')
  for(const prefix of ['把 Maya 那封的内容调整为：','主题《周报》的草稿，正文改成：','把发给 Maya 的邮件的正文改为：']){
    await h.action('focus',{taskId:leo.id})
    await h.say(prefix+prefix.length+'。')
    const s=await h.until(s=>s.tasks.every(t=>t.status==='draft'))
    assert.equal(s.tasks.find(t=>t.id===maya.id).body,prefix.length+'。',prefix)
    assert.equal(s.tasks.find(t=>t.id===leo.id).body,leo.body)
  }
})

test('a duplicate while the revision is queued acknowledges work in progress',async t=>{
  const h=setup(t,{delayMs:40});await h.draft()
  const request='内容调整为：周五见面。'
  await h.say(request)
  await h.say(request)
  assert.equal(h.state().tasks[0].revision,2)
  assert.match(h.state().messages.at(-1).text,/正在|尚在|处理中/)
  assert.equal((await h.until(s=>s.tasks[0].status==='draft')).tasks[0].body,'周五见面。')
})

test('intent recognition runs as an agent loop and uses live task tools', async t => {
  const calls: Array<{messages: any[]; options: any}> = []
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat(messages: any[], options: any) {
      calls.push({messages: structuredClone(messages), options})
      if (calls.length === 1) {
        return {content: '', model: 'fake-model', toolCalls: [
          {id: 'call-1', function: {name: 'list_tasks', arguments: '{}'}}
        ]}
      }
      return {content: '', model: 'fake-model', toolCalls: [
        {id: 'call-2', function: {name: 'submit_intent', arguments: JSON.stringify({
          intent: 'new', recipient: 'Maya', subject: '合作方同步', requirement: '替我跟合作方同步本周状况，写一份周报，请使用示例项目资料'
        })}}
      ]}
    }
  }
  const h = setup(t, {
    llm,
    decide: async ({kind, input}: any) => {
      if (kind === 'route') throw new Error('意图识别应由 Agent Loop 完成')
      if (kind === 'step') return {action: input.allowed[0], sourceId: input.availableSourceIds[0]}
      if (kind === 'compose') return {body: 'Maya，你好！\n' + input.evidence.join('') + '\n合作事项供你参考。'}
      throw new Error('unexpected decision')
    }
  })
  await h.say('替我跟合作方同步本周状况，写一份周报，请使用示例项目资料')
  const state = await h.until(s => s.tasks[0]?.status === 'draft')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].options.tools.some((tool: any) => tool.function.name === 'submit_intent'))
  assert.ok(calls[0].options.tools.some((tool: any) => tool.function.name === 'list_tasks'))
  assert.match(calls[0].messages[0].content, /工具调用模式/)
  const toolMessage = calls[1].messages.find((m: any) => m.role === 'tool')
  assert.equal(toolMessage.tool_call_id, 'call-1')
  assert.match(toolMessage.content, /"ok":true/)
  assert.equal(state.tasks[0].subject, '合作方同步')
  assert.equal(state.tasks[0].recipient, 'Maya')
})

test('intent agent submits model-extracted calendar title and content', async t => {
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat() {
      return {content: '', model: 'fake-model', toolCalls: [
        {id: 'call-calendar', function: {name: 'submit_intent', arguments: JSON.stringify({
          intent: 'calendar',
          calendar: {
            action: 'add', title: '会议', description: '测试提醒功能',
            date: '2026-12-18', start: '22:00', end: '22:30'
          }
        })}}
      ]}
    }
  }
  const h = setup(t, {
    llm,
    now: () => Date.parse('2026-12-18T21:00:00+08:00'),
    decide: async () => { throw new Error('日程路由不应落入旧的 decide 路径') }
  })
  await h.say('帮我安排一个今天晚上10:00的会议，会议内容是测试提醒功能。')
  const state = await h.until(s => s.calendarEvents.some((event: any) => event.title === '会议'))
  const event = state.calendarEvents.find((item: any) => item.title === '会议')
  assert.equal(event.description, '测试提醒功能')
  assert.equal(event.startAt, '2026-12-18T14:00:00.000Z')
  assert.equal(event.endAt, '2026-12-18T14:30:00.000Z')
  assert.match(state.messages.at(-1).text, /测试提醒功能/)
})

test('intent agent accepts an explicit midnight end without asking for an end time', async t => {
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat() {
      return {content: '', model: 'fake-model', toolCalls: [
        {id: 'call-midnight', function: {name: 'submit_intent', arguments: JSON.stringify({
          intent: 'calendar',
          calendar: {
            action: 'add', title: '会议', description: '如何使用agent',
            date: '2026-12-18', start: '23:30', end: '00:00'
          }
        })}}
      ]}
    }
  }
  const h = setup(t, {
    llm,
    now: () => Date.parse('2026-12-18T23:00:00+08:00'),
    decide: async () => { throw new Error('日程路由不应落入旧的 decide 路径') }
  })
  await h.say('帮我安排一个晚上，今天晚上11:30到12点的会议。会议内容《如何使用agent》')
  const state = await h.until(s => s.calendarEvents.some((event: any) => event.title === '会议'))
  assert.equal(state.questions.length, 0)
  assert.equal(state.calendarEvents.at(-1).startAt, '2026-12-18T15:30:00.000Z')
  assert.equal(state.calendarEvents.at(-1).endAt, '2026-12-18T16:00:00.000Z')
})

test('intent agent retries when a calendar intent omits calendar fields', async t => {
  let calls = 0
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat() {
      calls++
      return {content: '', model: 'fake-model', toolCalls: [
        calls === 1
          ? {id: 'call-missing', function: {name: 'submit_intent', arguments: JSON.stringify({intent: 'calendar'})}}
          : {id: 'call-fixed', function: {name: 'submit_intent', arguments: JSON.stringify({
              intent: 'calendar',
              calendar: {action: 'add', title: '会议', description: '测试提醒功能', date: '2026-12-18', start: '22:00'}
            })}
          }
      ]}
    }
  }
  const h = setup(t, {
    llm,
    now: () => Date.parse('2026-12-18T21:00:00+08:00'),
    decide: async () => { throw new Error('日程路由不应落入旧的 decide 路径') }
  })
  await h.say('帮我安排一个今天晚上10:00的会议，会议内容是测试提醒功能。')
  const state = await h.until(s => s.calendarEvents.some((event: any) => event.title === '会议'))
  assert.equal(calls, 2)
  assert.equal(state.calendarEvents[0].description, '测试提醒功能')
})

test('intent agent chooses the referenced pending calendar question instead of a rule directory', async t => {
  const db = new DatabaseSync(':memory:')
  const now = () => Date.parse('2026-12-18T21:30:00+08:00')
  let engine = createEngine({db, now, delayMs: 1})
  t.after(() => { engine.close(); db.close() })
  const say = (text: string) => engine.submit({id: randomUUID(), text})
  const until = async (pred: (state: any) => boolean) => {
    const end = Date.now() + 4000
    while (!pred(engine.snapshot()) && Date.now() < end) await sleep(3)
    const state = engine.snapshot()
    assert.ok(pred(state), JSON.stringify(state.questions))
    return state
  }
  await say('帮我安排今天晚上11点到11点半的会议，内容是测试提醒功能。')
  await until(state => state.calendarEvents.length === 1)
  await say('给小林写一封 Atlas 项目周报')
  await until(state => state.questions.some((question: any) => question.kind === 'contact'))
  await say('帮我安排一个今天晚上11点15分到11点45分的会议，会议内容《如何使用agent》')
  const ready = await until(state => state.questions.filter((question: any) => question.kind === 'calendar').length === 1 && state.questions.length === 2)
  const conflict = ready.questions.find((question: any) => question.kind === 'calendar')
  const keep = conflict.choices.find((choice: any) => choice.value === 'keep' || choice.id.includes('keep') || /仍然/.test(choice.label))
  assert.ok(keep)

  engine.close()
  let calls = 0
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat() {
      calls++
      return {content: '', model: 'fake-model', toolCalls: [
        {id: 'call-choose', function: {name: 'submit_intent', arguments: JSON.stringify({
          intent: 'choose', questionId: conflict.id, choiceId: keep.id
        })}}
      ]}
    }
  }
  engine = createEngine({
    db, now, delayMs: 1, llm,
    decide: async () => { throw new Error('明确指代的待确认问题应由 Agent Loop 处理') }
  })
  await say('仍然添加，取消之前11点到11:30的会议。')
  const state = await until(item => item.calendarEvents.length === 2)
  assert.equal(calls, 1)
  assert.equal(state.questions.length, 1)
  assert.doesNotMatch(state.messages.at(-1)!.text, /请先指出/)
})

test('semantic intent loop runs before the legacy focus and read rules', async t => {
  const db = new DatabaseSync(':memory:')
  let engine = createEngine({db, delayMs: 1})
  t.after(() => { engine.close(); db.close() })
  const say = (text: string) => engine.submit({id: randomUUID(), text})
  const until = async (pred: (state: any) => boolean) => {
    const end = Date.now() + 4000
    while (!pred(engine.snapshot()) && Date.now() < end) await sleep(3)
    const state = engine.snapshot()
    assert.ok(pred(state), JSON.stringify(state.messages.slice(-2)))
    return state
  }
  await say('给 Maya 写一封项目周报，请使用示例项目资料。')
  await until(state => state.tasks.some((task: any) => task.subject === '项目周报' && task.status === 'draft'))

  engine.close()
  let calls = 0
  const llm: any = {
    capability: 'llm', id: 'fake', model: 'fake-model', available: true,
    async chat() {
      calls++
      return {content: '', model: 'fake-model', toolCalls: [
        {id: 'call-chat', function: {name: 'submit_intent', arguments: JSON.stringify({
          intent: 'chat', reply: '模型判断这句话是查看说明，不是切换任务。'
        })}}
      ]}
    }
  }
  engine = createEngine({
    db, delayMs: 1, llm,
    decide: async () => { throw new Error('语义路由应由 Agent Loop 判断') }
  })
  await say('看看 项目周报')
  const state = await until(item => item.messages.at(-1)?.text.includes('模型判断这句话'))
  assert.equal(calls, 1)
  assert.match(state.messages.at(-1)!.text, /不是切换任务/)
})

test('intent agent finds a free slot and recommends it before the user confirms', async t => {
  let calls=0
  const slotsCalls:any[]=[]
  const llm:any={
    capability:'llm', id:'fake', model:'fake-model', available:true,
    async chat(){
      calls++
      if(calls===1)return {content:'',model:'fake-model',toolCalls:[
        {id:'call-slots',function:{name:'find_free_slots',arguments:JSON.stringify({date:'2026-12-19',period:'afternoon',durationMinutes:60})}},
      ]}
      return {content:'',model:'fake-model',toolCalls:[
        {id:'call-recommend',function:{name:'submit_intent',arguments:JSON.stringify({
          intent:'calendar',
          calendar:{action:'recommend',title:'会议',description:'讨论设计方案',date:'2026-12-19',start:'14:00',end:'15:00'},
        })}}
      ]}
    },
  }
  const h=setup(t,{
    llm,
    now:()=>Date.parse('2026-12-18T21:00:00+08:00'),
    freeSlots:(startMs:number,endMs:number,durationMinutes:number,workStart:number,workEnd:number,expand?:boolean)=>{
      slotsCalls.push({startMs,endMs,durationMinutes,workStart,workEnd,expand})
      return [{startAt:'2026-12-19T06:00:00.000Z',endAt:'2026-12-19T07:00:00.000Z'}]
    },
    decide:async()=>{throw new Error('日程路由不应落入旧的 decide 路径')},
  })
  await h.say('帮我在明天下午空闲的时间安排一个会议，用来讨论设计方案。')
  const pending=await h.until(state=>state.questions.some((question:any)=>question.kind==='calendar'))
  assert.equal(pending.calendarEvents.length,0)
  assert.equal(calls,2)
  assert.deepEqual(slotsCalls,[{
    startMs:Date.parse('2026-12-19T13:00:00+08:00'),
    endMs:Date.parse('2026-12-19T18:00:00+08:00'),
    durationMinutes:60,workStart:0,workEnd:24,expand:true,
  }])
  const q=pending.questions.find((question:any)=>question.kind==='calendar')
  assert.match(q.text,/2026-12-19 14:00–15:00/)
  assert.match(q.text,/讨论设计方案/)
  assert.ok(q.choices.some((choice:any)=>choice.id==='calendar-confirm'&&choice.label==='确认安排'))
  await h.action('choose',{questionId:q.id,choiceId:'calendar-confirm'})
  const done=await h.until(state=>state.calendarEvents.length===1)
  assert.equal(done.calendarEvents[0].title,'会议')
  assert.equal(done.calendarEvents[0].description,'讨论设计方案')
  assert.equal(done.calendarEvents[0].startAt,'2026-12-19T06:00:00.000Z')
  assert.equal(done.calendarEvents[0].endAt,'2026-12-19T07:00:00.000Z')
  assert.equal(done.questions.filter((question:any)=>question.id===q.id).length,0)
})

test('clearConversation clears the chat and pending cards while retaining tasks and memories', async t => {
  const h = setup(t, {delayMs:2})
  await h.say('记住：项目周报需要抄送小林。')
  const withMemory = await h.until(s => s.memories.length > 0)
  const memoryId = withMemory.memories[0].id
  await h.say('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。')
  const drafted = await h.until(s => s.tasks.some((task:any) => task.status === 'draft'))
  const task = drafted.tasks.find((item:any) => item.status === 'draft')
  assert.ok(task)
  const approval = await h.request(task.id)
  assert.ok(approval)
  assert.ok(h.state().messages.some((message:any) => message.role === 'user' && message.delivery === 'done'))

  await h.action('clearConversation')
  const cleared = h.state()
  assert.deepEqual(cleared.messages, [])
  assert.equal(cleared.summary, undefined)
  assert.deepEqual(cleared.questions, [])
  assert.deepEqual(cleared.approvals, [])
  assert.equal(cleared.tasks.length, 1)
  assert.equal(cleared.tasks[0].id, task.id)
  assert.equal(cleared.tasks[0].status, 'draft')
  assert.ok(cleared.memories.some((memory:any) => memory.id === memoryId))
  assert.ok(cleared.trace.some((entry:any) => entry.type === 'session.cleared'))

  h.restart()
  const reopened = h.state()
  assert.deepEqual(reopened.messages, [])
  assert.equal(reopened.tasks.length, 1)
  await h.say('你好')
  await h.until(s => s.messages.some((message:any) => message.role === 'user' && message.text === '你好' && message.delivery === 'done'))
})
