// Cross-check the chat bubble, the historical version API, actual speech inputs,
// playback completion and the mock mailbox in a single isolated browser session.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {installSpokenInput} from './spoken-input.mjs'
import {startDemo} from '../server/main.ts'

const live=process.env.VIKI_LIVE_DRAFT_SPEECH==='1'
if (!live) process.env.OPENAI_API_KEY=''
Object.assign(process.env,{VIKI_DB:':memory:',PORT:'0',VIKI_STEP_MS:'20'})
const app=await startDemo()
const base='http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT||'playwright')
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined})
  const page=await browser.newPage()
  page.setDefaultTimeout(live?90000:8000)
  const errors=[],spoken=[]
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',request=>{
    if(new URL(request.url()).pathname==='/api/voice/speech')spoken.push(request.postDataJSON().text)
  })
  if(!live){
    await page.route('**/api/voice/speech',route=>route.fulfill({
      status:200,contentType:'application/octet-stream',body:Buffer.alloc(4800)
    }))
  }
  if(live)await installSpokenInput(page)
  await page.goto(base)
  await page.locator('#service-status').getByText('工作台在线').waitFor()
  const input=page.locator('#message-input'),speech=page.locator('#play-toggle')
  const message=async text=>{await input.fill(text);await input.press('Enter')}
  const assistant=page.locator('#chat-feed .message:not(.user)')
  await speech.click() // silent automatic updates, even though the page has been activated
  assert.equal(await speech.getAttribute('aria-pressed'),'false')
  await message('给 Maya 写一封邮件，正文是“会议改到周五下午三点”。')
  const firstLink=assistant.filter({hasText:'就绪（v1）'}).getByRole('link')
  await firstLink.waitFor()
  const v1=app.engine.snapshot().tasks.find(t=>t.recipient==='Maya')
  assert.ok(v1 && v1.body.includes('周五'))
  assert.ok(!(await firstLink.locator('..').innerText()).includes('周五'))
  assert.deepEqual(spoken,[])

  await speech.click()
  await message('收件人改给 Leo。')
  const secondLink=assistant.filter({hasText:'就绪（v2）'}).getByRole('link')
  await secondLink.waitFor()
  const v2=app.engine.snapshot().tasks.find(t=>t.id===v1.id)
  assert.equal(v2.revision,2)
  async function finished(revision,previousCount=0){
    const deadline=Date.now()+(live?120000:8000)
    while(Date.now()<deadline){
      if(app.engine.snapshot().trace.filter(e=>e.type==='document.read.completed' && e.revision===revision).length>previousCount)return
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    const state=app.engine.snapshot()
    throw Error('未读完 v'+revision+' '+JSON.stringify({actions:state.trace.slice(-10).map(e=>[e.type,e.revision,e.reason]),
      turns:state.messages.slice(-4).map(m=>[m.kind,m.text]),notice:await page.locator('#notice-text').textContent(),errors,spoken}))
  }
  await finished(2)
  assert.ok(spoken.join('').includes(v2.body),JSON.stringify(spoken))
  assert.ok(!spoken.some(s=>s.includes('草稿已就绪')))

  const replacement='借我一百块钱，谢谢。'
  const revisionStart=spoken.length
  await message('内容调整为：'+replacement)
  await finished(3)
  const revisedLink=assistant.filter({hasText:'就绪（v3）'}).getByRole('link')
  await revisedLink.click()
  const dialog=page.getByRole('dialog').filter({hasText:'朗读此版本'})
  await dialog.locator('.mail-body').waitFor()
  assert.equal(new URL(page.url()).hash,'#/drafts/'+v1.id+'/versions/3')
  const revisedBody=await dialog.locator('.mail-body').innerText()
  assert.equal(revisedBody,replacement)
  const revisedSpeech=spoken.slice(revisionStart)
  assert.ok(revisedSpeech.includes(revisedBody),JSON.stringify(revisedSpeech))
  assert.ok(!revisedSpeech.some(text=>text.includes('周五')),JSON.stringify(revisedSpeech))
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  await speech.click()
  await secondLink.click()
  assert.equal(await dialog.locator('.mail-body').innerText(),v2.body)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})

  const before=app.engine.snapshot()
  const spokenBefore=spoken.length
  await firstLink.focus();await firstLink.press('Enter')
  await dialog.waitFor()
  assert.equal(await dialog.locator('.mail-body').innerText(),v1.body)
  assert.ok(page.url().endsWith('/versions/1'))
  assert.equal(spoken.length,spokenBefore)
  await dialog.getByRole('button',{name:'朗读此版本'}).click()
  await finished(1)
  const oldAudio=spoken.slice(spokenBefore).join('')
  assert.ok(oldAudio.includes(v1.body))
  assert.match(oldAudio,/v\s*1|版本\s*[一1]|第\s*[一1]\s*版/i)
  let voiceTranscript,firstPartialMs
  if(live){
    const transport={batches:0,bytes:0,ends:0,errors:[]}
    page.on('request',r=>{
      if (!/\/api\/voice\/[^/]+\/audio$/.test(new URL(r.url()).pathname))return
      transport.batches++
      for(const packet of r.postDataJSON().packets){
        transport.bytes+=packet.audio ? Buffer.byteLength(packet.audio,'base64') : 0
        if(packet.end)transport.ends++
      }
    })
    page.on('response',r=>{if(r.status()>=400)transport.errors.push([new URL(r.url()).pathname,r.status()])})
    await page.keyboard.press('Escape')
    // Re-enable spoken replies; this run also verifies the real hold-to-talk path.
    await speech.click()
    const reply=await fetch(base+'/api/voice/speech',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({text:'请帮我朗读一下，给玛雅的第一版邮件草稿。',voice:'alloy',format:'pcm'})})
    assert.equal(reply.status,200)
    const clip=Buffer.from(await reply.arrayBuffer()).toString('base64')
    const dispatchFn=type=>page.evaluate(type=>window.dispatchEvent(new KeyboardEvent(type,{key:'Fn',code:'Fn',bubbles:true,cancelable:true})),type)
    assert.equal(await input.inputValue(),'')
    await input.focus();await dispatchFn('keydown')
    await page.waitForFunction(()=>document.querySelector('#voice-connect').getAttribute('aria-pressed')==='true')
    await page.evaluate(clip=>window.playUserClip(clip),clip)
    const interim=await page.waitForFunction(()=>document.querySelector('#message-input').value.trim() || false).catch(async error=>{
      const snapshot=app.engine.snapshot()
      throw Error('按住 Fn 期间未出现实时字幕 '+JSON.stringify({transport,errors,
        trace:snapshot.trace.slice(-15).map(e=>e.type),voice:await page.locator('#voice-status').innerText(),
        notice:await page.locator('#notice-text').innerText(),clipBytes:Buffer.byteLength(clip,'base64'),
        model:process.env.OPENAI_TRANSCRIBE_MODEL||'gpt-live-transcribe'}),{cause:error})
    })
    assert.ok((await interim.jsonValue()).length>0)
    const held=app.engine.snapshot()
    const onset=held.trace.findLast(e=>e.type==='voice.onset')
    const partial=held.trace.findLast(e=>e.type==='voice.partial' && e.segmentId===onset?.segmentId)
    assert.ok(onset && partial && !held.messages.some(m=>m.segmentIds?.includes(onset.segmentId)))
    firstPartialMs=partial.observedAt-onset.observedAt
    const count=held.trace.filter(e=>e.type==='document.read.completed'&&e.revision===1).length
    const submitted=page.waitForResponse(r=>r.url().endsWith('/api/message') &&
      r.request().postDataJSON()?.segmentIds?.includes(onset.segmentId))
    await dispatchFn('keyup')
    await page.waitForFunction(()=>document.querySelector('#voice-connect').getAttribute('aria-pressed')==='false')
    const response=await submitted
    assert.ok(response.ok(),'口述发言提交失败 '+response.status())
    const turns=(await response.json()).state.messages
    const user=turns.find(m=>m.role==='user' && m.segmentIds?.includes(onset.segmentId))
    const heard=turns.findLast(m=>m.role==='assistant' && m.turnId===user?.id)
    voiceTranscript=user?.rawText
    assert.ok(voiceTranscript && heard?.kind==='draft.read' && heard.document.taskId===v1.id &&
      heard.document.revision===1,JSON.stringify({voiceTranscript,reply:heard?.text}))
    await finished(1,count)
  }
  const after=app.engine.snapshot()
  assert.equal(after.focusTaskId,before.focusTaskId)
  assert.equal(after.approvals.length,0);assert.equal(after.sent.length,0)
  assert.deepEqual(errors,[])
  console.log(JSON.stringify({actualOpenAISpeech:live,voiceTranscript,firstPartialMs,automaticVersion:3,replayedVersion:1,
    audioRequests:spoken.length,simulatedDeliveries:after.sent.length,errors:errors.length}))
}finally {await browser?.close();await app.stop()}
