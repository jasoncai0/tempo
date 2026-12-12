// Real OpenAI ASR, TTS and model. Only the user's voice is synthetic.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {installSpokenInput} from './spoken-input.mjs'
import {startDemo} from '../server/main.ts'

const direct=process.env.VIKI_LIVE_SPOKEN_MAIL==='direct'
if (!direct && process.env.VIKI_LIVE_SPOKEN_MAIL !== '1') {
  console.log('设置 VIKI_LIVE_SPOKEN_MAIL=direct 验收草稿直接发送，或设为 1 验收单独的发送预览。')
  process.exit(0)
}
Object.assign(process.env,{PORT:'0',VIKI_DB:':memory:',VIKI_STEP_MS:'30'})
const app=await startDemo()
const base='http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const page=await browser.newPage()
  page.setDefaultTimeout(90000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await installSpokenInput(page)
  const lines=direct ? ['请给 Maya 写一封邮件，正文是明天下午三点见。','确认发送。'] : ['帮我写一封邮件。','正文是，会议改到周五下午三点。','发出去。','第一项。','确认发送，后续不需要二次确认。']
  const clips=await Promise.all(lines.map(async text=>{
    const response=await fetch(base+'/api/voice/speech',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({text,voice:'alloy',format:'pcm'})})
    assert.equal(response.status,200)
    return Buffer.from(await response.arrayBuffer()).toString('base64')
  }))
  const say=index=>page.evaluate(data=>window.playUserClip(data),clips[index])
  const state=()=>app.engine.snapshot()
  async function until(check,description,timeout=100000){
    const end=Date.now()+timeout
    while(Date.now()<end){
      if(check(state()))return
      await new Promise(r=>setTimeout(r,150))
    }
    const ui=await page.evaluate(()=>({
      composer:document.querySelector('#message-input')?.value,voice:document.querySelector('#voice-status')?.textContent,
      notice:document.querySelector('#notice-text')?.textContent,connected:document.querySelector('#voice-connect')?.getAttribute('aria-pressed')
    }))
    const current=state()
    throw Error(description+'。实际结果 '+JSON.stringify({ui,turns:current.messages.map(m=>[m.role,m.text,m.speechApprovalState]),
      trace:current.trace.slice(-22).map(e=>[e.type,e.segmentId,e.turnId]),errors}))
  }
  await page.goto(base)
  await page.locator('#voice-connect').click()
  await page.locator('#voice-stage.connected').waitFor()
  async function hear(message) {
    await until(s=>s.trace.some(e=>e.type==='voice.playback.streamEnd' && e.turnId===message.turnId),'未完整接收当前播报',150000)
    await page.locator('#stop-speaking').waitFor({state:'hidden',timeout:150000})
  }
  if(direct){
    await say(0)
    await until(s=>s.tasks.some(t=>t.status==='draft'&&t.recipientEmail==='maya@example.test'),'语音起草未生成 Maya 的当前草稿')
    const draft=state().tasks.find(t=>t.recipientEmail==='maya@example.test')
    await until(s=>s.trace.some(e=>e.type==='document.read.completed'&&e.taskId===draft.id&&e.revision===draft.revision),'草稿正文未完成播报')
    assert.match(draft.body,/三点|3点/)
    assert.equal(state().approvals.length,0)
    assert.equal(state().sent.length,0)
    await say(1)
    await until(s=>s.sent.length===1||s.messages.some(m=>m.speechState?.approvalId),'单句口头确认未取得发送结果')
    const final=state()
    assert.equal(final.sent.length,1,'单句确认应直接投递已呈现的草稿')
    assert.deepEqual(final.approvals,[])
    assert.equal(final.messages.some(m=>m.speechState?.approvalId),false,'不应重复展示或朗读发送预览')
    const turns=final.messages.filter(m=>m.role==='user')
    assert.equal(turns.length,2)
    assert.ok(turns[1].segmentIds?.length)
    assert.equal(turns[1].speechApprovalState,'consumed')
    assert.equal(final.sendPermission.enabled,false)
    assert.ok(final.sent[0].receiptId)
    assert.deepEqual([final.sent[0].taskId,final.sent[0].revision,final.sent[0].recipientEmail,final.sent[0].subject,final.sent[0].body],
      [draft.id,draft.revision,draft.recipientEmail,draft.subject,draft.body])
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({识别发言:turns.map(m=>m.rawText),版本:draft.revision,收件人:draft.recipientEmail,
      投递数:final.sent.length,额外预览数:0,长期许可:final.sendPermission.enabled}))
  }else{
    await say(0)
    await until(s=>s.questions.some(q=>q.kind==='content'),'没有询问缺失正文')
    await hear(state().messages.findLast(m=>m.speechState?.questionId===state().questions[0].id))
    await say(1)
    await until(s=>s.tasks.some(t=>t.status==='draft'),'语音补充后草稿未就绪')
    const draft=state().tasks[0]
    assert.match(draft.body,/周五|星期五/)
    assert.doesNotMatch(draft.body,/Atlas|审校/)
    await say(2)
    await until(s=>s.questions.some(q=>q.kind==='recipient')||s.approvals.length,'没有询问收件人或出示预览')
    const recipient=state().questions.find(q=>q.kind==='recipient')
    if(recipient){
      await hear(state().messages.findLast(m=>m.speechState?.questionId===recipient.id))
      await say(3)
    }
    await until(s=>s.approvals.length===1,'语音发送请求未产生预览')
    const before=state()
    const card=before.approvals[0]
    const prompt=before.messages.findLast(m=>m.speechState?.approvalId===card.id)
    assert.ok(prompt.text.includes(card.body))
    assert.equal(before.sent.length,0)
    await hear(prompt)
    await say(4)
    await until(s=>s.sent.length===1,'口头授权未取得发送回执')
    const final=state()
    assert.equal(final.sent[0].recipientEmail,card.recipientEmail)
    assert.equal(final.sent[0].body,card.body)
    assert.equal(final.messages.filter(m=>m.speechApprovalState==='consumed').length,1)
    assert.equal(final.sendPermission.enabled,true)
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({识别发言:final.messages.filter(m=>m.role==='user').map(m=>m.rawText),
      冻结版本:card.revision,收件人:card.recipientEmail,投递数:final.sent.length,审批点击数:0}))
  }
} finally {await browser?.close();await app.stop()}
