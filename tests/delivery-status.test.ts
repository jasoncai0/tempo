import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {createEngine} from '../server/engine.ts'

function mailbox(t, delayMs=2) {
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,delayMs,decide:async ({kind})=>{
    if(kind==='replyReview')return {safe:false,reason:'本轮没有工具依据的退信或失败记录',reply:'目前没有退信或投递失败的记录。'}
    return kind==='route'?{intent:'chat',reply:'邮箱服务器拒绝了邮件，SMTP 550，收件箱已满。'}:null
  }})
  t.after(()=>{engine.close();db.close()})
  const state=()=>engine.snapshot()
  const act=(type,fields={})=>engine.act({type,...fields})
  async function until(read) {
    const end=Date.now()+3000
    while(Date.now()<end) {const value=read(state());if(value)return value;await sleep(2)}
    assert.fail('未在规定时间内收到模拟邮箱的状态变化')
  }
  async function say(text) {
    const id=randomUUID()
    await engine.submit({id,text})
    return state().messages.filter(m=>m.role==='assistant' && m.turnId===id).at(-1)?.text || ''
  }
  async function draft(name='Maya',subject='预算') {
    const previous=state().tasks.length
    await say('给 '+name+' 写一封邮件，主题：'+subject+'。正文：请周五参加会议。')
    return until(s=>s.tasks.length===previous+1 && s.tasks.at(-1).status==='draft' && s.tasks.at(-1))
  }
  async function send(task) {
    await act('requestSend',{taskId:task.id})
    const approvalId=state().approvals.find(a=>a.taskId===task.id).id
    await act('approve',{approvalId})
  }
  return {state,act,until,say,draft,send,db}
}
const invented=/收件箱已满|邮箱服务器拒绝|SMTP 550|\b[45]\d\d\b/

test('queries about missing receipts and an unsent draft preserve the preview without inventing a refusal',async t=>{
  const h=mailbox(t)
  assert.match(await h.say('有退信吗？'),/没有.*(?:拒绝|退信)/)
  const draft=await h.draft()
  await h.act('requestSend',{taskId:draft.id})
  const pending=h.state().approvals[0].id
  const text=await h.say('给 Maya 的邮件发出去了吗？')
  assert.match(text,/等待确认|等待.*确认|尚未提交/)
  assert.doesNotMatch(text,invented)
  assert.equal(h.state().approvals[0].id,pending)
  assert.equal(h.state().sent.length,0)
})

test('the read path describes acceptance from the mock mailbox and challenges a false failure premise',async t=>{
  const h=mailbox(t),draft=await h.draft()
  await h.send(draft)
  await h.until(s=>s.tasks[0].status==='sent')
  const result=await h.say('Maya 的邮件投递成功了吗？')
  assert.match(result,/模拟邮箱.*(?:受理|成功回执)/)
  const reason=await h.say('发送失败的原因是什么？')
  assert.match(reason,/没有.*(?:拒绝|失败)/)
  assert.match(reason,/受理|成功回执/)
  assert.doesNotMatch(reason,invented)
  assert.equal(h.state().sent.length,1)
})

test('the initial refusal and cause follow-ups cite the preset, preserving both receipts after retry',async t=>{
  const h=mailbox(t),draft=await h.draft()
  await h.act('simulateFailure')
  await h.send(draft)
  const failed=await h.until(s=>s.tasks[0].status==='failed' && s.messages.at(-1).text)
  assert.match(failed,/模拟.*(?:预设|设置)|演示.*(?:预设|设置)/)
  assert.equal(h.state().mockNextFailure,false)
  await h.act('clearSimulatedFailure')
  const cause=await h.say('上次发送失败的原因是什么？')
  assert.match(cause,/mock_rejected/)
  const detail=await h.say('具体的退信代码是多少？')
  assert.match(detail,/没有.*(?:SMTP|退信码|错误码)/)
  assert.doesNotMatch(cause+detail,invented)
  assert.equal(h.state().sent.length,0)
  await h.send(draft)
  await h.until(s=>s.tasks[0].status==='sent')
  const retry=await h.say('刚才为什么发送失败？')
  assert.match(retry,/模拟.*(?:预设|设置)|演示.*(?:预设|设置)/)
  assert.match(retry,/随后|之后|最近一次/)
  assert.match(retry,/受理|成功回执/)
  assert.doesNotMatch(retry,invented)
  assert.equal(h.state().sent.length,1)
})

test('multiple target matches require clarification and an explicit absent recipient cannot select another task',async t=>{
  const h=mailbox(t)
  await h.draft('Maya','预算')
  await h.draft('Maya','排期')
  const which=await h.say('给 Maya 的邮件发送成功了吗？')
  assert.match(which,/哪一?封/)
  assert.match(which,/预算/)
  assert.match(which,/排期/)
  const scoped=await h.say('预算那封')
  assert.match(scoped,/预算/)
  assert.match(scoped,/尚未提交/)
  assert.match(await h.say('给 Alice 的邮件发送成功了吗？'),/没有找到/)
  assert.equal(h.state().approvals.length,0)
})

test('an unacknowledged operation is still being verified even when its mailbox write is already visible',async t=>{
  const h=mailbox(t),draft=await h.draft()
  await h.act('simulateLostReceipt')
  await h.act('simulateLookupUnavailable',{active:true})
  await h.send(draft)
  await h.until(s=>s.tasks[0].status==='verifying' && s.sent.length===1)
  const result=await h.say('刚才那封是发成功了还是被拒收了？')
  assert.match(result,/核实|核对|尚未取得/)
  assert.doesNotMatch(result,/已受理|已拒绝|已送达|mock_rejected/)
})

test('failure injection can be inspected and cleared only before consumption and clearing leaves a lost-receipt preset intact',async t=>{
  const h=mailbox(t),draft=await h.draft()
  assert.equal(h.state().mockNextFailure,false)
  await h.act('simulateFailure')
  assert.equal(h.state().mockNextFailure,true)
  await h.act('clearSimulatedFailure')
  assert.equal(h.state().mockNextFailure,false)
  await h.send(draft)
  await h.until(s=>s.tasks[0].status==='sent')
  const other=await h.draft('Leo','评审')
  await h.act('simulateLostReceipt')
  await h.act('clearSimulatedFailure')
  await h.send(other)
  await h.until(s=>s.tasks.at(-1).status==='verifying')
})

test('a unique historical refusal and a later acceptance can be found after subsequent unrelated draft activity',async t=>{
  const h=mailbox(t)
  const older=await h.draft('Maya','评审')
  await h.send(older)
  await h.until(s=>s.tasks[0].status==='sent')
  const task=await h.draft('Maya','预算')
  await h.act('simulateFailure')
  await h.send(task)
  await h.until(s=>s.tasks[1].status==='failed')
  await h.send(task)
  await h.until(s=>s.tasks[1].status==='sent')
  const focused=await h.draft('Leo','排期')
  assert.match(await h.say('有没有退信？'),/1 次拒绝/)
  assert.equal(h.state().focusTaskId,focused.id)
  await h.say('你好')
  for(const query of ['发送失败的原因是什么？','有具体 SMTP 错误码吗？','刚才给 Maya 那封邮件为什么失败，现在发成功了吗？']) {
    const report=await h.say(query)
    assert.match(report,/预算.*mock_rejected.*随后.*成功回执/s)
    assert.doesNotMatch(report,invented)
  }
  assert.equal(h.state().sent.length,2)
})

test('unsolicited model claims cannot invent a refusal on unrelated chat',async t=>{
  const h=mailbox(t)
  assert.doesNotMatch(await h.say('我们随便聊聊吧'),invented)
  assert.ok(h.state().trace.some(e=>e.type==='chat.reply.filtered'&&e.reply==='目前没有退信或投递失败的记录。'))
  assert.equal(h.state().tasks.length,0)
})

test('a draft-ready comparison keeps the original plural focus for subsequent editing',async t=>{
  const h=mailbox(t)
  await h.draft('Maya','预算')
  await h.draft('Leo','排期')
  await h.say('Maya 和 Leo 的邮件都准备好了吗？')
  await h.say('把这封缩短')
  assert.equal(h.state().questions.at(-1).kind,'target')
  assert.equal(h.state().questions.at(-1).choices.length,2)
})
