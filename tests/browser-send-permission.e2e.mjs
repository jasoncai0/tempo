// Chromium and a fresh simulated mailbox. No physical microphone or external mail service.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { startDemo } from '../server/main.ts'

const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
Object.assign(process.env,{OPENAI_API_KEY:'',VIKI_DB:':memory:',PORT:'0',VIKI_STEP_MS:'15'})
const app=await startDemo()
const origin='http://127.0.0.1:'+app.server.address().port
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const context=await browser.newContext()
  const page=await context.newPage()
  page.setDefaultTimeout(7000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(origin)
  await page.locator('#service-status.online').waitFor()
  await page.locator('#play-toggle').click()
  const box=page.locator('#message-input')
  const state=async()=>(await fetch(origin+'/api/state')).json()
  const send=async()=>{
    const response=page.waitForResponse(r=>r.url()===origin+'/api/message' && r.request().method()==='POST')
    await box.press('Enter')
    const r=await response
    assert.equal(r.status(),200)
    await page.waitForFunction(()=>!document.getElementById('message-input').value)
    return r.request().postDataJSON()
  }
  const say=async text=>{await box.fill(text);return send()}
  const ready=async()=>page.locator('#task-list .task-item').filter({hasText:'草稿就绪'}).first().waitFor()
  const mailbox=page.getByRole('dialog',{name:'模拟邮箱'})
  const openMail=()=>page.locator('[data-panel="mail"]').click()
  await openMail()
  await mailbox.getByText('模拟邮件免重复确认',{exact:true}).waitFor()
  assert.ok((await mailbox.innerText()).includes('未启用'))
  await page.locator('#close-dialog').click()
  const grant='确认发送，后续不需要二次确认'
  await box.fill('确认发送，')
  const created=await fetch(origin+'/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    id:crypto.randomUUID(),text:'给 Maya 写一封邀请邮件，正文写：请周五参加评审。',mode:'typed'
  })})
  assert.equal(created.status,200)
  await ready()
  const original=(await state()).tasks[0]
  await box.press('End');await page.keyboard.insertText('后续不需要二次确认')
  const unbound=await send()
  assert.ok(!unbound.draftId && !unbound.approvalId)
  assert.equal((await state()).sent.length,0)
  // A real update reaches this page while the words are still being entered.
  await box.fill('确认发送，')
  const edit=await fetch(origin+'/api/message',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),text:'改给 Leo',mode:'typed'})})
  assert.equal(edit.status,200)
  await page.locator('#task-list .task-item').filter({hasText:'Leo · v2'}).getByText('草稿就绪').waitFor()
  await box.press('End');await page.keyboard.insertText('后续不需要二次确认')
  const stale=await send()
  assert.equal(stale.draftId,original.id);assert.equal(stale.draftRevision,1)
  const untouched=await state()
  assert.equal(untouched.sent.length,0);assert.equal(untouched.sendPermission.enabled,false)
  const accepted=await say(grant)
  assert.equal(accepted.draftId,original.id);assert.equal(accepted.draftRevision,2)
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='1')
  let live=await state()
  assert.equal(live.sendPermission.enabled,true)
  assert.equal(live.sent[0].recipientEmail,'leo@example.test');assert.equal(live.sent[0].revision,2)
  await say('给 Maya 写一封邀请邮件，正文写：请周一参加技术讨论。')
  await ready()
  assert.equal((await state()).sent.length,1)
  await say('发出去')
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='2')
  live=await state();assert.equal(live.sent[1].recipientEmail,'maya@example.test')
  await say('给 Leo 写一封邀请邮件，正文写：请周三参加设计评审。写完后发出去。')
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='3')
  assert.match((await state()).sent.at(-1).body,/周三/)
  await say('给 Maya 写一封邀请邮件，正文写：请周四参加设计评审。')
  await ready()
  const direct=page.getByRole('button',{name:'确认发送',exact:true})
  const editor=await context.newPage()
  await editor.goto(origin)
  await editor.locator('#service-status.online').waitFor()
  await editor.locator('#message-input').fill('另一处还有发言待处理')
  await page.waitForFunction(()=>document.querySelector('[data-direct-send]')?.disabled)
  assert.equal((await state()).sent.length,3)
  await editor.locator('#message-input').fill('')
  const attempts=[]
  await page.route('**/api/action',route=>{
    const body=route.request().postDataJSON()
    if(body.type==='confirmDraft'){
      attempts.push(body)
      if(attempts.length===1)return route.abort()
    }
    return route.continue()
  })
  await direct.click()
  await page.locator('#notice-text').getByText(/暂时无法连接/).waitFor()
  assert.equal((await state()).sent.length,3)
  await direct.click()
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='4')
  assert.equal(attempts.length,2);assert.ok(attempts[0].requestId)
  assert.deepEqual(attempts[0],attempts[1])
  assert.match((await state()).sent.at(-1).body,/周四/)
  await editor.close()
  await openMail()
  await mailbox.getByRole('button',{name:'撤销免重复确认'}).click()
  await mailbox.getByText('未启用',{exact:true}).waitFor()
  assert.equal((await state()).sendPermission.enabled,false)
  await page.locator('#close-dialog').click()
  await say('给 Leo 写一封邀请邮件，正文写：请周二参加技术讨论。')
  await ready()
  await say('发出去')
  await page.locator('[data-approve]').waitFor()
  assert.equal((await state()).sent.length,4)
  await page.getByRole('button',{name:'拒绝',exact:true}).click()
  await direct.click()
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='5')

  // Another tab opens and reads the same revision while the sender keeps its preview.
  await say('给 Maya 写一封邀请邮件，正文写：请周一参加评审。')
  await ready()
  const body='请周五参加评审。'
  for(const day of ['二','三','四','五']){
    await say('内容调整为：请周'+day+'参加评审。')
  }
  const version=page.locator('#chat-feed a[href$="/versions/5"]').last()
  await version.waitFor()
  const href=await version.getAttribute('href')
  await say('发给 Maya')
  const preview=page.getByRole('dialog',{name:'发送确认',exact:true})
  await preview.getByText(body,{exact:true}).waitFor()
  const frozen=(await state()).approvals[0]
  assert.equal(frozen.recipientEmail,'maya@example.test')
  assert.equal(frozen.revision,5)

  const reader=await context.newPage()
  reader.on('pageerror',e=>errors.push(e.message))
  // Exercise the playback controls without calling an external speech provider.
  await reader.route('**/api/voice/speech',route=>route.fulfill({
    status:200,contentType:'application/octet-stream',body:Buffer.alloc(4800)
  }))
  await reader.goto(new URL(href,origin).href)
  await reader.locator('#service-status.online').waitFor()
  const versionDialog=reader.locator('#tool-dialog')
  await versionDialog.getByText(body,{exact:true}).waitFor()
  const completed=reader.waitForResponse(r=>r.url()===origin+'/api/trace' &&
    r.request().postDataJSON()?.type==='document.read.completed' &&
    r.request().postDataJSON()?.revision===5)
  await versionDialog.getByRole('button',{name:'朗读此版本'}).click()
  assert.equal((await completed).status(),200)
  const beacon=Promise.withResolvers()
  function observeDisconnect(req,res){
    if(req.url==='/api/disconnect' && req.method==='POST')res.once('finish',beacon.resolve)
  }
  app.server.on('request',observeDisconnect)
  try {
    // Navigation runs pagehide before Chrome tears down the tab and its event stream.
    await reader.goto('about:blank')
    await reader.close()
    await Promise.race([beacon.promise,delay(3000).then(()=>{throw Error('未收到只读页关闭通知')})])
  } finally {app.server.off('request',observeDisconnect)}
  assert.equal((await state()).approvals[0]?.id,frozen.id,'只读页关闭撤销了发送页的预览')
  // Losing the connection can also close a reader without delivering its pagehide beacon.
  const lostReader=await context.newPage()
  await lostReader.addInitScript(()=>{navigator.sendBeacon=()=>false})
  const stream=lostReader.waitForRequest(r=>new URL(r.url()).pathname==='/api/events')
  await lostReader.goto(new URL(href,origin).href)
  await lostReader.locator('#service-status.online').waitFor()
  const lostClientId=new URL((await stream).url()).searchParams.get('clientId')
  assert.ok(lostClientId)
  await lostReader.close()
  await page.waitForFunction(async clientId=>{
    const {trace}=await fetch('/api/state').then(r=>r.json())
    return trace.some(e=>e.type==='session.disconnected' && e.connectionId===clientId)
  },lostClientId,{timeout:12000,polling:250})
  assert.equal((await state()).approvals[0]?.id,frozen.id,'只读页事件连接超时撤销了发送页的预览')
  assert.equal((await state()).sent.length,5)
  const confirmation=await say('确认发送')
  assert.equal(confirmation.approvalId,frozen.id)
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='6')
  await say('确认发送')
  const receipts=(await state()).sent
  assert.equal(receipts.length,6)
  assert.equal(receipts.at(-1).operationId,frozen.operationId)
  assert.equal(receipts.at(-1).body,body)
  assert.equal(receipts.at(-1).revision,5)
  assert.equal(receipts.at(-1).recipientEmail,'maya@example.test')

  // The first confirmation on a ready draft completes delivery without a new preview.
  const nextBody='请周六参加评审。'
  await say('给 Leo 写一封邀请邮件，正文写：'+nextBody)
  await ready()
  const previewWatch=await page.evaluateHandle(()=>{
    const watch={appeared:false}
    const observer=new MutationObserver(changes=>{
      for(const change of changes) for(const node of change.addedNodes) {
        if(node.nodeType===1 && (node.matches('[data-approve]') || node.querySelector('[data-approve]'))) watch.appeared=true
      }
    })
    observer.observe(document.querySelector('#pending-list'),{childList:true,subtree:true})
    return {watch,observer}
  })
  const first=await say('确认发送')
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='7')
  assert.equal(await previewWatch.evaluate(({watch,observer})=>{observer.disconnect();return watch.appeared}),false)
  await previewWatch.dispose()
  const ordinary=await state()
  assert.equal(ordinary.approvals.length,0)
  assert.equal(ordinary.sendPermission.enabled,false)
  assert.equal(ordinary.sent.at(-1).taskId,first.draftId)
  assert.equal(ordinary.sent.at(-1).revision,first.draftRevision)
  assert.equal(ordinary.sent.at(-1).recipientEmail,'leo@example.test')
  assert.ok(ordinary.sent.at(-1).body.includes(nextBody))

  await say('以后发邮件不用每次确认')
  await say('给 Maya 写一封邮件，正文写：请周日参加讨论。')
  await ready()
  await say('确认发送')
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='8')
  const standing=await state()
  assert.equal(standing.sendPermission.enabled,true)
  assert.equal(standing.approvals.length,0)
  assert.ok(standing.sent.at(-1).body.includes('请周日参加讨论。'))

  await say('撤销免重复确认')
  await say('给 Maya 写一封邮件，正文写：明天上午十点开会。')
  await ready()
  const selected=(await state()).tasks.find(t=>t.recipient==='Maya' && t.status==='draft')
  await say('内容调整为：明天上午十一点开会。')
  await page.locator('#task-list [data-task="'+selected.id+'"]').getByText(/v2/).waitFor()
  await say('另外给 Leo 写一封邮件，正文写：请回复会议时间。')
  const candidates=page.locator('#task-list .task-item').filter({hasText:'草稿就绪'})
  await candidates.nth(1).waitFor()
  const leo=(await state()).tasks.find(t=>t.recipient==='Leo' && t.status==='draft')
  const openVersion=async (taskId,revision)=>{
    await page.locator('#chat-feed a[href="/#/drafts/'+taskId+'/versions/'+revision+'"]').last().click()
    await page.locator('#tool-dialog .mail-body').waitFor()
  }
  const versionPanel=page.locator('#tool-dialog')
  const closeVersion=async()=>{
    await page.locator('#close-dialog').click()
    await versionPanel.waitFor({state:'hidden'})
  }
  const noSelection=await say('确认发送')
  assert.ok(!noSelection.draftId && !noSelection.approvalId)
  assert.equal((await state()).sent.length,8)
  await openVersion(selected.id,1)
  assert.equal(await versionPanel.getByRole('button',{name:'确认发送',exact:true}).count(),0)
  await closeVersion()
  const obsolete=await say('确认发送')
  assert.ok(!obsolete.draftId && !obsolete.approvalId)
  assert.equal((await state()).sent.length,8)
  await openVersion(selected.id,2)
  await closeVersion()
  const chosen=await say('确认发送')
  assert.equal(chosen.draftId,selected.id)
  assert.equal(chosen.draftRevision,2)
  assert.equal(chosen.draftSelected,true)
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='9')
  const nine=(await state()).sent
  assert.equal(nine.at(-1).taskId,selected.id)
  assert.ok(nine.at(-1).body.includes('十一点'))
  await say('确认发送')
  assert.equal((await state()).sent.length,9)
  await openVersion(leo.id,1)
  await versionPanel.getByRole('button',{name:'确认发送',exact:true}).click()
  await versionPanel.getByText('已发送到模拟邮箱',{exact:true}).waitFor()
  assert.equal(await versionPanel.getByRole('button',{name:'确认发送',exact:true}).count(),0)
  const ten=(await state()).sent
  assert.equal(ten.length,10)
  assert.equal(ten.at(-1).taskId,leo.id)
  assert.equal(ten.at(-1).recipientEmail,'leo@example.test')
  await closeVersion()
  await say('给 Maya 写一封邮件，正文写：周一下午来开会。')
  await ready()
  const mayaFocus=(await state()).tasks.find(t=>t.recipient==='Maya' && t.status==='draft')
  await say('另外给 Leo 写一封邮件，正文写：周二下午来开会。')
  await candidates.nth(1).waitFor()
  const leoFocus=(await state()).tasks.find(t=>t.recipient==='Leo' && t.status==='draft')
  await openVersion(mayaFocus.id,1)
  await closeVersion()
  const leoRow=page.locator('#task-list [data-task="'+leoFocus.id+'"]')
  await leoRow.locator('.task-focus').click()
  await leoRow.getByText('当前对象',{exact:true}).waitFor()
  const focused=await say('确认发送')
  assert.equal(focused.draftId,leoFocus.id)
  await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='11')
  assert.equal((await state()).sent.at(-1).taskId,leoFocus.id)
  assert.deepEqual(errors,[])
  console.log('Chrome 发送验收通过：直接确认、多个草稿选择、旧版只读、原预览独立、模拟回执和重试去重。')
} finally { await browser?.close();await app.stop() }
