// Opt-in Chromium acceptance test. Audio capture uses a file-backed virtual microphone.
// Only remote ASR/TTS and transcript correction are substituted. The browser worklet,
// VAD, audio transport/bridge, approval checks, draft persistence and mailbox run normally.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createDemoHttp } from '../server/http.ts'
import { createEngine } from '../server/engine.ts'
import { createInbox } from '../server/inbox.ts'
import { handleVoice } from '../server/voice.ts'

const { chromium } = createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
const directory = mkdtempSync(join(tmpdir(),'viki-card-audio-'))
const wav = join(directory,'virtual-input.wav')
const rate = 48000
const samples = Buffer.alloc(rate * 2)
for (let i=0;i<rate;i++) {
  const t=i/rate
  samples.writeInt16LE(Math.round(12500*Math.sin(2*Math.PI*420*t)*(0.65+0.35*Math.sin(2*Math.PI*9*t))),i*2)
}
const header=Buffer.alloc(44)
header.write('RIFF'); header.writeUInt32LE(36+samples.length,4); header.write('WAVEfmt ',8)
header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22)
header.writeUInt32LE(rate,24); header.writeUInt32LE(rate*2,28); header.writeUInt16LE(2,32)
header.writeUInt16LE(16,34); header.write('data',36); header.writeUInt32LE(samples.length,40)
writeFileSync(wav,Buffer.concat([header,samples]))

let nextTranscript = null
let connections = 0
let committed = 0
let clockOffset = 0
let slowPreview = false
const spoken = []
const errors = []
class TranscriptionSocket extends EventTarget {
  static OPEN = 1
  static CONNECTING = 0
  readyState = 0
  itemId = null
  constructor() {
    super()
    connections++
    queueMicrotask(() => { this.readyState=1; this.dispatchEvent(new Event('open')) })
  }
  receive(payload) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(payload)})) }
  send(frame) {
    const event = JSON.parse(frame)
    if (event.type === 'session.update') this.receive({type:'session.updated'})
    if (event.type === 'input_audio_buffer.append' && !this.itemId && nextTranscript) {
      const pcm = Buffer.from(event.audio,'base64')
      let peak = 0
      for (let i=0;i+1<pcm.length;i+=2) peak=Math.max(peak,Math.abs(pcm.readInt16LE(i)))
      if (peak<300) return
      this.itemId = randomUUID()
      this.sentRest=false
      this.receive({type:'conversation.item.input_audio_transcription.delta',item_id:this.itemId,delta:nextTranscript.slice(0,2)})
    }
    else if (event.type==='input_audio_buffer.append' && this.itemId && !this.sentRest && nextTranscript==='请查收附见'){
      this.sentRest=true
      this.receive({type:'conversation.item.input_audio_transcription.delta',item_id:this.itemId,delta:nextTranscript.slice(2)})
    }
    if (event.type === 'input_audio_buffer.commit') {
      if (!this.itemId || !nextTranscript) throw Error('Unexpected empty virtual microphone segment')
      this.receive({type:'input_audio_buffer.committed',item_id:this.itemId})
      this.receive({type:'conversation.item.input_audio_transcription.completed',item_id:this.itemId,transcript:nextTranscript})
      this.itemId=null; nextTranscript=null; committed++
    }
  }
  close() { this.readyState=3; this.dispatchEvent(new Event('close')) }
}

const originalSocket = globalThis.WebSocket
const originalFetch = globalThis.fetch
const originalKey = process.env.OPENAI_API_KEY
process.env.OPENAI_API_KEY = 'offline-test'
globalThis.WebSocket = TranscriptionSocket
globalThis.fetch = async (url, options) => {
  const target = new URL(url)
  if (target.hostname === '127.0.0.1') return originalFetch(url,options)
  assert.equal(target.origin,'https://api.openai.com')
  const body = JSON.parse(options.body)
  if (target.pathname === '/v1/audio/speech') {
    spoken.push({text:body.input,voice:body.voice})
    const duration = (slowPreview && body.input.includes('发送预览')) || body.input.includes('星期六下午三点交稿') ? 3 : 0.12
    const pcm = Buffer.alloc(Math.round(duration*24000)*2)
    for (let i=0;i<pcm.length/2;i++) pcm.writeInt16LE(Math.round(600*Math.sin(2*Math.PI*300*i/24000)),i*2)
    return new Response(pcm)
  }
  assert.equal(target.pathname,'/v1/chat/completions')
  const raw=body.messages.at(-1).content
  return Response.json({choices:[{message:{content:raw==='请查收附见' ? '请查收附件' : raw}}]})
}

const db = new DatabaseSync(':memory:')
let http
const engine = createEngine({db,delayMs:10,now:() => Date.now()+clockOffset,emit:() => http?.publish()})
http = createDemoHttp({engine,inbox:createInbox(db),handleVoice,runtime:() => ({configured:true})})
let browser, page
const state = async () => (await fetch(origin+'/api/state')).json()
let origin
async function waitFor(label, condition, timeout=12000) {
  const deadline=Date.now()+timeout
  let s
  do {
    s=await state()
    if (condition(s)) return s
    await delay(50)
  } while(Date.now()<deadline)
  throw Error(label+' 超时 '+JSON.stringify({tasks:s.tasks.map(t => [t.recipient,t.revision,t.status]),
    last:s.messages.slice(-4).map(m => [m.role,m.intent,m.text]),notice:await page.locator('#notice-text').textContent(),
    trace:s.trace.slice(-12).map(e => e.type),speech:spoken.slice(-2),errors}))
}
async function pulse(text) {
  assert.equal(nextTranscript,null)
  nextTranscript=text
  const before=committed
  await page.evaluate(() => window.pulseVirtualMicrophone())
  await waitFor('VAD 定稿 '+text,() => committed===before+1)
}
async function say(text) {
  const before=(await state()).messages.filter(m => m.role==='user' && m.text===text).length
  await pulse(text)
  return waitFor('自动提交 '+text,s=>s.messages.filter(m=>m.role==='user' && m.text===text && m.delivery==='done').length>before)
}
async function connect() {
  await page.locator('#voice-connect').click()
  await page.waitForFunction(() => document.querySelector('#voice-stage').classList.contains('connected'))
}
async function heard(match, start) {
  await waitFor('音频播放',() => spoken.slice(start).some(s=>match.test(s.text)))
  // Match the actual Web Audio finish path (the stop-playback control hides when
  // the last sound finishes). Receiving the TTS request alone could be premature.
  await page.locator('#stop-speaking').waitFor({state:'hidden'})
}
async function previewForMaya() {
  const previous=spoken.length
  await say('发给 Maya')
  const s=await waitFor('生成新预览',s=>s.approvals.some(a=>a.recipient==='Maya'))
  await heard(/发送预览/,previous)
  return s.approvals.find(a=>a.recipient==='Maya')
}

try {
  await new Promise((resolve,reject) => {http.server.once('error',reject);http.server.listen(0,'127.0.0.1',resolve)})
  origin='http://127.0.0.1:'+http.server.address().port
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,args:[
    '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture='+wav,'--autoplay-policy=no-user-gesture-required'
  ]})
  const context=await browser.newContext({permissions:['microphone']})
  // Gate the real Chrome virtual-input track on demand. Each opening goes through
  // the application's normal 24 kHz AudioWorklet and silence detector.
  await context.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream=await capture(constraints)
      const ctx=new AudioContext()
      await ctx.resume()
      const source=ctx.createMediaStreamSource(stream), gate=ctx.createGain(), output=ctx.createMediaStreamDestination()
      gate.gain.value=0
      source.connect(gate);gate.connect(output)
      window.holdVirtualMicrophone=active=>gate.gain.setValueAtTime(active ? 1 : 0,ctx.currentTime)
      window.pulseVirtualMicrophone=() => {
        const at=ctx.currentTime+0.02
        gate.gain.setValueAtTime(1,at);gate.gain.setValueAtTime(0,at+0.38)
      }
      return output.stream
    }
  })
  page=await context.newPage()
  page.setDefaultTimeout(12000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(origin)
  await page.locator('#service-status.online').waitFor()
  assert.equal(await page.locator('#composer textarea').count(),1)
  assert.equal(await page.locator('#live-draft, #draft-editors, #draft-text').count(),0)
  await connect()
  await pulse('切换到沉稳音色')
  await page.waitForFunction(() => document.querySelector('#voice-role').value==='onyx')
  await say('给 Maya 写一封项目周报，请使用示例项目资料')
  await waitFor('Maya 的草稿',s=>s.tasks.some(t=>t.recipient==='Maya' && t.status==='draft'))
  await say('另外给 Leo 写一封项目邀请邮件，正文写：邀请你周五参加评审。')
  await waitFor('Leo 的草稿',s=>s.tasks.some(t=>t.recipient==='Leo' && t.status==='draft'))
  await say('把给 Leo 的那封加一句请带上评审表。')
  await waitFor('修改后的 Leo 草稿',s=>s.tasks.some(t=>t.recipient==='Leo' && t.status==='draft' && t.revision===2))
  await say('Maya 和 Leo 的两封邮件都准备好了吗')
  const optionsStart=spoken.length
  await say('发出去')
  const question=(await waitFor('收件人选项',s=>s.questions.some(q=>q.kind==='target'))).questions.find(q=>q.kind==='target')
  await heard(/第\s*1\s*项/,optionsStart)
  const options=spoken.slice(optionsStart).map(s=>s.text).join('')
  assert.match(options,/第\s*2\s*项/)
  assert.ok(options.includes('Maya') && options.includes('Leo'))
  const item=question.choices.findIndex(c=>c.label.includes('Leo'))
  assert.ok(item===0 || item===1)
  const previewStart=spoken.length
  await say(item===0 ? '第一项' : '第二项')
  const approved=(await waitFor('所选冻结版本',s=>s.approvals.length===1)).approvals[0]
  assert.equal(approved.recipient,'Leo')
  assert.equal(approved.revision,2)
  assert.match(approved.body,/请带上评审表/)
  await heard(/发送预览/,previewStart)
  const preview=spoken.slice(previewStart).map(s=>s.text).join('')
  assert.ok(spoken.slice(previewStart).some(s=>s.voice==='onyx' && s.text.includes('发送预览')))
  for (const part of [approved.recipientEmail,approved.subject,approved.body,'版本 '+approved.revision]) assert.ok(preview.includes(part),'预览内容缺少 '+part)

  // Another page's real unsent input must block the spoken confirmation.
  const editor=await context.newPage()
  await editor.goto(origin)
  await editor.locator('#service-status.online').waitFor()
  await editor.locator('#message-input').fill('我还在改')
  await waitFor('其他页面待提交',s=>s.guarded)
  await say('确认发送')
  await waitFor('其他页面待提交时拒绝确认',s=>s.messages.some(m=>m.speechApprovalState==='blocked'))
  assert.equal((await state()).sent.length,0)
  await editor.locator('#message-input').fill('')
  await waitFor('所有发言解除占用',s=>!s.guarded)
  const reread=spoken.length
  await say('重读发送预览')
  await heard(/发送预览/,reread)
  await say('确认发送')
  const sent=(await waitFor('唯一回执',s=>s.sent.length===1)).sent[0]
  assert.equal(sent.recipientEmail,approved.recipientEmail)
  assert.equal(sent.revision,approved.revision)
  assert.equal(sent.body,approved.body)
  assert.equal(sent.operationId,approved.operationId)
  const repeated=await say('确认发送')
  assert.ok(!repeated.messages.findLast(m=>m.role==='user').speechApprovalId)
  assert.equal(repeated.sent.length,1)
  assert.equal(connections,1)

  await previewForMaya()
  await say('不要发送')
  await waitFor('否定关闭卡片',s=>!s.approvals.length)
  assert.equal((await state()).sent.length,1)
  await previewForMaya()
  clockOffset+=310000
  await waitFor('预览到期',s=>!s.approvals.length)
  await say('确认发送')
  assert.equal((await state()).sent.length,1)
  clockOffset=0

  slowPreview=true
  const beforePreview=spoken.length
  await say('发给 Maya')
  await waitFor('待打断的预览开始播放',s=>spoken.slice(beforePreview).some(s=>s.text.includes('发送预览')) &&
    s.trace.some(e=>e.type==='voice.playback.start' && e.turnId===s.messages.findLast(m=>m.speechState?.approvalId)?.turnId))
  await say('确认发送')
  assert.equal((await state()).sent.length,1)
  slowPreview=false
  await page.locator('#voice-connect').click()
  await waitFor('挂断后原预览关闭',s=>!s.approvals.length)
  await connect()
  await say('确认发送')
  assert.equal((await state()).sent.length,1)

  await pulse('切换到手动提交模式')
  await page.waitForFunction(() => document.querySelector('[data-mode="manual"]').getAttribute('aria-pressed')==='true')
  const textarea=page.locator('#message-input')
  const fnKey=type=>page.evaluate(type=>{
    document.activeElement.dispatchEvent(new KeyboardEvent(type,{key:'Fn',code:'Fn',bubbles:true,cancelable:true}))
  },type)
  const beforeFn=(await state()).trace.filter(e=>e.type==='voice.partial').length
  const commitsBeforeFn=committed, connectionsBeforeFn=connections
  await fnKey('keydown')
  await page.getByText('Fn · 松开挂断',{exact:true}).waitFor()
  nextTranscript='请查收附见'
  await page.evaluate(()=>window.holdVirtualMicrophone(true))
  await waitFor('Fn 按住期间收到临时识别',s=>s.trace.filter(e=>e.type==='voice.partial').length>beforeFn)
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='请查收附见')
  await page.evaluate(()=>window.holdVirtualMicrophone(false))
  await page.waitForTimeout(460) // longer than the normal VAD silence threshold
  assert.equal(committed,commitsBeforeFn)
  assert.equal(await textarea.inputValue(),'请查收附见')
  await fnKey('keyup')
  await page.waitForFunction(()=>document.querySelector('#voice-connect').getAttribute('aria-pressed')==='false')
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='请查收附件')
  assert.equal(committed,commitsBeforeFn+1)
  assert.ok(!(await state()).messages.some(m=>m.text==='请查收附件'))
  const voiceAttempts=[]
  const pausedRequest=page.waitForRequest(req=>req.url()===origin+'/api/message' && req.postDataJSON()?.text==='请查收附件')
  const releasePaused=Promise.withResolvers()
  await page.route('**/api/message',async route=>{
    const payload=route.request().postDataJSON()
    if(payload.text==='请查收附件'){
      voiceAttempts.push(payload)
      if(voiceAttempts.length===1){
        await releasePaused.promise
        return route.abort()
      }
    }
    return route.continue()
  })
  await page.locator('#send-text').click()
  await pausedRequest
  try {assert.equal(await textarea.inputValue(),'','手动提交语音后立即清空')} finally {releasePaused.resolve()}
  await page.getByRole('button',{name:'重试提交',exact:true}).waitFor()
  assert.equal(await textarea.inputValue(),'请查收附件')
  await textarea.press('Enter')
  const fnSent=await waitFor('暂停后手动提交校对后的文字',s=>s.messages.some(m=>m.text==='请查收附件' && m.delivery==='done'))
  assert.equal(voiceAttempts.length,2)
  assert.deepEqual(voiceAttempts[0],voiceAttempts[1])
  const fnTurn=fnSent.messages.find(m=>m.role==='user' && m.text==='请查收附件')
  assert.equal(fnTurn.rawText,'请查收附见')
  assert.equal(fnTurn.submitMode,'manual')
  assert.equal(fnTurn.segmentIds.length,1)
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='')
  await connect()
  assert.equal(connections,connectionsBeforeFn+1)
  const manual='请看看我现在的任务进度'
  const edited='请看看 Maya 的项目进度'
  const beforeManual=(await state()).trace.filter(e=>e.type==='voice.partial').length
  const hearing=pulse(manual)
  await waitFor('只显示拾音状态',s=>s.trace.filter(e=>e.type==='voice.partial').length>beforeManual)
  assert.equal(await textarea.inputValue(),'')
  await hearing
  await page.waitForFunction(expected=>document.querySelector('#message-input').value===expected,manual)
  const continuation='还有这周的安排'
  await pulse(continuation)
  await page.waitForFunction(expected=>document.querySelector('#message-input').value.endsWith(expected),continuation)
  assert.ok((await textarea.inputValue()).startsWith(manual))
  assert.equal(await page.locator('#composer textarea').count(),1)
  await textarea.fill(edited)
  await page.reload()
  await page.waitForFunction(expected=>document.querySelector('#message-input').value===expected,edited)
  assert.equal(await textarea.inputValue(),edited)
  assert.ok(!(await state()).messages.some(m=>m.role==='user' && (m.text===manual || m.text===edited)))
  await connect()
  await pulse('提交发言')
  const done=await waitFor('提交编辑后的语音草稿',s=>s.messages.some(m=>m.role==='user' && m.text===edited && m.delivery==='done'))
  const edits=done.messages.filter(m=>m.role==='user' && m.text===edited)
  assert.equal(edits.length,1)
  assert.ok(edits[0].rawText.includes(manual) && edits[0].rawText.includes(continuation))
  assert.equal(edits[0].segmentIds.length,2)
  assert.equal(done.sent.length,1)
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='')
  await pulse('切换到自动提交模式')
  const prefix='正在输入：'
  await textarea.fill(prefix)
  const beforeMixed=(await state()).trace.filter(e=>e.type==='voice.partial').length
  const dictating=pulse('确认发送')
  await waitFor('输入已有文字时收到临时识别',s=>s.trace.filter(e=>e.type==='voice.partial').length>beforeMixed)
  assert.equal(await textarea.inputValue(),prefix)
  await textarea.fill('修改后的前缀：')
  await dictating
  await page.waitForFunction(()=>document.querySelector('#message-input').value.includes('确认发送'))
  const combined=await textarea.inputValue()
  assert.ok(combined.startsWith('修改后的前缀：'))
  await delay(1100)
  assert.ok(!(await state()).messages.some(m=>m.text===combined),'既有文字和听写应等待用户提交')
  await textarea.press('Enter')
  const mixed=await waitFor('回车提交混合输入',s=>s.messages.some(m=>m.role==='user' && m.text===combined && m.delivery==='done'))
  const modified=mixed.messages.filter(m=>m.role==='user' && m.text===combined)
  assert.equal(modified.length,1)
  assert.equal(modified[0].edited,true)
  assert.equal(modified[0].rawText,'确认发送')
  assert.equal(modified[0].submitMode,'manual')
  assert.ok(!modified[0].speechApprovalId)
  assert.equal(mixed.sent.length,1)
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='')
  const typed='用键盘输入，再用语音提交'
  await textarea.fill(typed)
  await pulse('切换到清晰音色')
  await page.waitForFunction(()=>document.querySelector('#voice-role').value==='alloy')
  assert.equal(await textarea.inputValue(),typed)
  await pulse('提交发言')
  await waitFor('语音提交已有键盘文字',s=>s.messages.some(m=>m.role==='user' && m.text===typed && m.submitMode==='typed'))
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='')
  await textarea.fill('准备取消的键盘内容')
  await pulse('丢弃这段发言')
  await page.waitForFunction(()=>document.querySelector('#message-input').value==='')
  assert.ok(!(await state()).messages.some(m=>m.text==='准备取消的键盘内容'))
  const grant='确认发送，后续不需要二次确认'
  const originalMaya=(await state()).tasks.find(t=>t.recipient==='Maya' && t.status==='draft')
  const mayaFocus=page.locator('#task-list [data-task="'+originalMaya.id+'"] .task-focus')
  await mayaFocus.click()
  const beforeGrant=(await state()).sequence
  const beforeRefusal=spoken.length
  const staleGrant=pulse(grant)
  await waitFor('语音起音时冻结旧草稿',s=>s.trace.some(e=>e.sequence>beforeGrant && e.type==='voice.partial'))
  const update=await fetch(origin+'/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    id:randomUUID(),text:'把给 Maya 的那封加一句请周六回复。',mode:'typed'
  })})
  assert.equal(update.status,200)
  await waitFor('识别期间草稿已改变',s=>s.tasks.some(t=>t.id===originalMaya.id && t.revision===originalMaya.revision+1))
  await staleGrant
  const refused=await waitFor('拒绝绑定到旧版本的语音',s=>s.messages.some(m=>m.role==='user' && m.text===grant && m.delivery==='done'))
  const staleTurn=refused.messages.find(m=>m.role==='user' && m.text===grant)
  assert.equal(staleTurn.draftRevision,originalMaya.revision)
  assert.ok(!staleTurn.speechApprovalId)
  assert.equal(refused.sendPermission.enabled,false)
  assert.equal(refused.sent.length,1)
  await heard(/失效|已经更新|已变化|核对/,beforeRefusal)
  const speechStart=spoken.length
  const maya=(await state()).tasks.find(t=>t.recipient==='Maya' && t.status==='draft')
  await mayaFocus.click()
  await say(grant)
  const authorized=await waitFor('发件并启用模拟邮箱免重复确认',s=>s.sendPermission?.enabled && s.sent.length===2)
  const grantTurn=authorized.messages.findLast(m=>m.role==='user' && m.text===grant)
  assert.equal(grantTurn.draftId,maya.id)
  assert.equal(grantTurn.draftRevision,maya.revision)
  assert.equal(authorized.sent.at(-1).recipientEmail,maya.recipientEmail)
  assert.equal(authorized.sent.at(-1).body,maya.body)
  await heard(/免重复确认|无需.+确认|免二次确认|不再.+确认/,speechStart)
  await heard(/已发送到模拟邮箱/,speechStart)
  // Answer a new clarification by voice without touching the question card.
  const startQuestion=spoken.length
  await say('给小林写一封邀请邮件，正文写：请周五参加评审。')
  const ask=(await waitFor('语音创建联系人问题',s=>s.questions.length===1)).questions[0]
  await heard(/第\s*1\s*项/,startQuestion)
  const spokenAddress='voice-review@example.test',afterVoice='保留我刚输入的下一条发言'
  const arrived=page.waitForRequest(req=>req.url()===origin+'/api/message' && req.postDataJSON()?.text===spokenAddress)
  const release=Promise.withResolvers(),answers=[]
  await page.route('**/api/message',async route=>{
    const payload=route.request().postDataJSON()
    if(payload.text===spokenAddress){
      answers.push(payload)
      if(answers.length===1){await release.promise;return route.abort()}
    }
    return route.fallback()
  })
  await pulse(spokenAddress)
  await arrived
  try{
    assert.equal(await textarea.inputValue(),'','自动提交语音后立即清空')
    await textarea.fill(afterVoice)
  }finally{release.resolve()}
  await page.getByRole('button',{name:'重试上一条发言'}).click()
  const answered=await waitFor('口答自由答案创建指定草稿',s=>!s.questions.length && s.tasks.some(t=>t.recipientEmail===spokenAddress))
  assert.equal(answers.length,2);assert.deepEqual(answers[0],answers[1])
  assert.equal(answers[0].questionId,ask.id)
  assert.equal(answers[0].mode,'auto')
  assert.equal(await textarea.inputValue(),afterVoice)
  assert.equal(answered.sent.length,2)
  assert.equal(answered.messages.filter(m=>m.role==='user' && m.text===spokenAddress).length,1)
  // Ask and answer across physically separate Fn connections. The reply between
  // holds plays on the independent output context and binds the following answer.
  await textarea.fill('')
  const originalCalendar=await state()
  async function fnSay(text) {
    const initial=await state()
    const startSequence=initial.sequence
    const previous=new Set(initial.messages.map(m=>m.id))
    await fnKey('keydown')
    await page.getByText('Fn · 松开挂断',{exact:true}).waitFor()
    await page.waitForFunction(()=>document.querySelector('#voice-connect').getAttribute('aria-pressed')==='true')
    assert.equal(nextTranscript,null)
    nextTranscript=text
    await page.evaluate(()=>window.holdVirtualMicrophone(true))
    await waitFor('Fn 临时字幕 '+text,s=>s.trace.some(e=>e.sequence>startSequence && e.type==='voice.partial'))
    await page.evaluate(()=>window.holdVirtualMicrophone(false))
    await fnKey('keyup')
    await page.waitForFunction(()=>document.querySelector('#voice-connect').getAttribute('aria-pressed')==='false')
    const submitted=await waitFor('Fn 松键提交 '+text,s=>s.messages.some(m=>!previous.has(m.id) && m.role==='user' && m.text===text && m.delivery==='done'))
    return submitted.messages.findLast(m=>m.role==='user' && m.text===text)
  }
  const calendarPromptStart=spoken.length
  const calendarRequest=await fnSay('帮我添加日程，标题是设计评审')
  const waitingForTime=await waitFor('日程缺时间时发问',s=>s.questions.some(q=>q.kind==='calendar' && q.turnId===calendarRequest.id))
  const timeQuestion=waitingForTime.questions.find(q=>q.kind==='calendar' && q.turnId===calendarRequest.id)
  const timePrompt=waitingForTime.messages.find(m=>m.role==='assistant' && m.questionId===timeQuestion.id)
  assert.equal(waitingForTime.calendarEvents.length,originalCalendar.calendarEvents.length)
  await heard(/时间|几点/,calendarPromptStart)
  assert.ok(spoken.slice(calendarPromptStart).map(part=>part.text).join('').includes(timePrompt.text))

  const originalVersion=await (await fetch(origin+'/api/drafts/'+encodeURIComponent(maya.id)+'/versions/1')).json()
  const readStart=spoken.length
  const readTurn=await fnSay('读一下给 Maya 的 v1 草稿')
  const afterRead=await waitFor('Fn 松键后已读完指定草稿',s=>s.trace.some(e=>e.type==='document.read.completed' && e.turnId===readTurn.id))
  const readMessage=afterRead.messages.find(m=>m.kind==='draft.read' && m.turnId===readTurn.id)
  assert.equal(readMessage.document.taskId,maya.id)
  assert.equal(readMessage.document.revision,1)
  assert.equal(spoken.slice(readStart).map(part=>part.text).join(''),'给 Maya 的 v1 草稿。\n'+originalVersion.document.body)
  assert.ok(afterRead.questions.some(q=>q.id===timeQuestion.id))
  assert.deepEqual(afterRead.sent,originalCalendar.sent)

  const calendarSpeechStart=spoken.length
  const timeAnswer=await fnSay('明天下午三点')
  assert.notEqual(timeAnswer.connectionId,calendarRequest.connectionId)
  assert.equal(timeAnswer.questionId,timeQuestion.id)
  const scheduled=await waitFor('创建一条日程',s=>s.calendarEvents.length===originalCalendar.calendarEvents.length+1)
  const appointment=scheduled.calendarEvents.find(e=>e.title==='设计评审')
  assert.ok(appointment)
  assert.equal(appointment.timeZone,'Asia/Shanghai')
  const stamp=value=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'}).format(new Date(value))
  const tomorrow=stamp(Date.parse(timeAnswer.createdAt)+86400000).split(' ')[0]
  assert.equal(stamp(appointment.startAt),tomorrow+' 15:00')
  assert.equal(stamp(appointment.endAt),tomorrow+' 15:30')
  const creation=scheduled.trace.find(e=>e.type==='calendar.created' && e.calendarEventId===appointment.id)
  const confirmation=scheduled.messages.find(m=>m.role==='assistant' && m.calendarEventId===appointment.id)
  assert.ok(creation && confirmation)
  assert.equal(confirmation.operationId,creation.operationId)
  assert.equal(confirmation.turnId,timeAnswer.id)
  await heard(/设计评审/,calendarSpeechStart)
  assert.ok(spoken.slice(calendarSpeechStart).map(part=>part.text).join('').includes(confirmation.text))
  assert.deepEqual(scheduled.sent,originalCalendar.sent)
  assert.deepEqual(scheduled.tasks.map(t=>t.id),originalCalendar.tasks.map(t=>t.id))
  await fnSay('撤销免重复确认')
  const mayaRequest=await fnSay('给 Maya 写一封邮件，正文写：星期五下午三点交稿。')
  const mayaReady=await waitFor('可直接确认的 Maya 草稿',s=>s.tasks.some(t=>t.turnId===mayaRequest.id && t.status==='draft'))
  const selected=mayaReady.tasks.find(t=>t.turnId===mayaRequest.id)
  const panel=page.locator('#tool-dialog')
  await page.locator('#chat-feed a[href="/#/drafts/'+selected.id+'/versions/1"]').click()
  await panel.getByText(selected.body,{exact:true}).waitFor()
  const competing=randomUUID()
  const other=await fetch(origin+'/api/message',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:competing,text:'另外给 Leo 写一封邮件，正文写：星期六下午三点交稿。',mode:'typed'})})
  assert.equal(other.status,200)
  const reading=await waitFor('Leo 正文已开始播放',s=>s.trace.some(e=>e.type==='document.read.started' && e.turnId===competing))
  const competingDraft=reading.tasks.find(t=>t.turnId===competing)
  const conflicted=await fnSay('确认发送')
  assert.ok(!conflicted.draftId && !conflicted.approvalId,'屏幕草稿与正在口播的草稿不一致，应等待用户指定')
  const afterConflict=await state()
  assert.equal(afterConflict.sent.length,scheduled.sent.length)
  await page.locator('#close-dialog').click()
  await panel.waitFor({state:'hidden'})
  await page.locator('#chat-feed a[href="/#/drafts/'+competingDraft.id+'/versions/1"]').click()
  await panel.getByText(competingDraft.body,{exact:true}).waitFor()
  const chosen=await fnSay('确认发送')
  const direct=await waitFor('一次口述直接交付所选版本',s=>s.sent.length===scheduled.sent.length+1)
  assert.equal(chosen.draftSelected,true)
  assert.equal(chosen.draftId,competingDraft.id)
  assert.equal(chosen.draftRevision,1)
  assert.equal(direct.sent.at(-1).body,competingDraft.body)
  assert.equal(direct.sent.at(-1).recipientEmail,'leo@example.test')
  assert.equal(direct.sendPermission.enabled,false)
  assert.equal(direct.approvals.length,0)
  assert.deepEqual(errors,[])
  console.log('Chrome 虚拟麦克风验收通过',JSON.stringify({utterances:committed,recipient:sent.recipient,revision:sent.revision,ordinaryReceipts:done.sent.length,
    permissionRecipient:maya.recipient,receiptsAfterPermission:authorized.sent.length,manualEdits:edits.length,
    fnDraftRevision:readMessage.document.revision,calendarTitle:appointment.title,calendarStart:appointment.startAt,
    calendarMailDeliveries:scheduled.sent.length-originalCalendar.sent.length,directVoiceRecipient:direct.sent.at(-1).recipient,
    directVoiceRevision:chosen.draftRevision,deliveriesWhileScreenAndSpeechDisagreed:afterConflict.sent.length-scheduled.sent.length}))
} finally {
  await browser?.close()
  await http.close()
  engine.close();db.close()
  globalThis.fetch=originalFetch;globalThis.WebSocket=originalSocket
  if(originalKey===undefined)delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY=originalKey
  rmSync(directory,{recursive:true,force:true})
}
