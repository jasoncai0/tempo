// The browser and workbench run locally. Each run starts with an isolated database.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {startDemo} from '../server/main.ts'

Object.assign(process.env,{VIKI_DB:':memory:',PORT:'0',VIKI_STEP_MS:'20',OPENAI_API_KEY:''})
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
const app=await startDemo()
const base='http://127.0.0.1:'+app.server.address().port
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const page=await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors=[],speech=[]
  page.on('pageerror',error=>errors.push(error.message))
  page.on('request',r=>{if(r.url().includes('/api/voice/speech'))speech.push(r.url())})
  await page.addInitScript(()=>sessionStorage.setItem('viki.ui.speech','off'))
  await page.goto(base)
  await page.locator('#service-status').getByText('工作台在线').waitFor()

  // Unknown or malformed presentations retain the old readable bubble. Untrusted text stays text.
  const rendering=await page.evaluate(async()=>{
    const {messageRow}=await import('/ui-view.js')
    const message={role:'assistant',id:'example',text:'兼容文本',kind:'draft.ready',presentationVersion:1,
      document:{type:'draftVersion',taskId:'task/案例#1',revision:1},
      display:[{type:'text',value:'给 Maya 的'},{type:'documentLink',label:'《<b>邮件</b>》'}]}
    const row=messageRow(message)
    const invalid=[{role:'user'},{kind:'future.reply'},{presentationVersion:2},{document:null},
      {document:{...message.document,revision:0}},{display:[{type:'html',value:'<b>正文</b>'}]}]
    return {href:row.querySelector('a')?.getAttribute('href'),
      readHref:messageRow({...message,kind:'draft.read'}).querySelector('a')?.getAttribute('href'),label:row.querySelector('a')?.textContent,
      markup:row.querySelectorAll('.message-text b').length,fallback:invalid.map(change=>{
        const node=messageRow({...message,...change}).querySelector('.message-text')
        return [node.textContent,node.querySelectorAll('a').length]
      })}
  })
  assert.equal(rendering.href,'/#/drafts/task%2F%E6%A1%88%E4%BE%8B%231/versions/1')
  assert.equal(rendering.label,'《<b>邮件</b>》')
  assert.equal(rendering.readHref,rendering.href)
  assert.equal(rendering.markup,0)
  assert.ok(rendering.fallback.every(([text,links])=>text==='兼容文本' && links===0))

  async function say(text) {
    const response=await page.request.post(base+'/api/message',{data:{mode:'typed',text,id:crypto.randomUUID()}})
    assert.ok(response.ok(),await response.text())
  }
  const state=()=>app.engine.snapshot()
  function setTaskDate(taskId, iso) {
    const rows=app.db.prepare("SELECT id,data FROM viki_records WHERE kind='task'").all()
    for (const row of rows) {
      if (row.id!==taskId) continue
      const data=JSON.parse(row.data)
      data.createdAt=iso
      app.db.prepare("UPDATE viki_records SET data=? WHERE kind='task' AND id=?").run(JSON.stringify(data),taskId)
      return
    }
    throw new Error('task not found: '+taskId)
  }
  const chat=page.locator('#chat-feed')
  const modal=page.locator('#tool-dialog')
  const body=modal.locator('.mail-body')
  await say('另外给 Leo 写一封进展邮件，请使用示例项目资料')
  await chat.locator('a[href$="/versions/1"]').first().waitFor()
  const leo=state().tasks.find(task=>task.recipient==='Leo')
  assert.ok(leo)
  setTaskDate(leo.id,new Date(Date.now()-86400000).toISOString())
  await say('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。')
  const id=state().tasks.find(task=>task.recipient==='Maya').id
  const first=chat.locator('a[href$="/drafts/'+encodeURIComponent(id)+'/versions/1"]').first()
  await first.waitFor()
  const firstHref=await first.getAttribute('href')
  const v1=state().tasks.find(task=>task.id===id).body
  await say('把昨天给 Leo 那封里的延期风险也加进去')
  const second=chat.locator('a[href$="/versions/2"]').first()
  await second.waitFor()
  const secondHref=await second.getAttribute('href')
  const v2=state().tasks.find(task=>task.id===id).body
  assert.notEqual(v1,v2)
  const before=state()
  await first.focus()
  await page.keyboard.press('Enter')
  await body.getByText(v1,{exact:true}).waitFor()
  assert.equal(new URL(page.url()).hash,new URL(firstHref,base).hash)
  assert.match(await modal.innerText(),/Maya.*maya@example.test/)
  assert.match(await modal.innerText(),/v1/)
  const latest=modal.getByRole('link',{name:'查看最新版',exact:true})
  assert.equal(await latest.getAttribute('href'),secondHref)
  assert.ok(await modal.getByRole('button',{name:'朗读此版本'}).isVisible())
  assert.equal(await modal.getByRole('button',{name:/发送/}).count(),0)
  await latest.click()
  await body.getByText(v2,{exact:true}).waitFor()
  await modal.getByRole('button',{name:'确认发送',exact:true}).waitFor()
  await page.goBack()
  await body.getByText(v1,{exact:true}).waitFor()
  await page.reload()
  await body.getByText(v1,{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await page.waitForFunction(()=>!document.querySelector('#tool-dialog').open && location.hash==='')
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('href')),firstHref)
  await page.goForward()
  await body.getByText(v1,{exact:true}).waitFor()
  const opened=state().trace.filter(e=>e.type==='document.opened' && e.taskId===id)
  const firstId=before.messages.find(message=>message.kind==='draft.ready' && message.document?.taskId===id && message.document.revision===1)?.id
  assert.ok(firstId && opened.some(e=>e.revision===1 && e.messageId===firstId))
  assert.ok(opened.some(e=>e.revision===2))
  assert.equal(state().focusTaskId,before.focusTaskId)
  assert.deepEqual(state().approvals,before.approvals)
  assert.deepEqual(state().sent,before.sent)
  assert.deepEqual(speech,[])

  // A slow earlier request must not replace a newer view or record a successful open.
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  await say('发给 Leo')
  await page.getByRole('dialog',{name:'发送确认',exact:true}).waitFor()
  const pending=state().approvals
  assert.equal(pending.length,1)
  const focusBeforeOpen=state().focusTaskId
  await first.click()
  await body.getByText(v1,{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  assert.deepEqual(state().approvals,pending)
  assert.equal(state().focusTaskId,focusBeforeOpen)
  assert.deepEqual(state().sent,before.sent)
  const release=Promise.withResolvers(),started=Promise.withResolvers()
  const oldPattern='**/api/drafts/'+encodeURIComponent(id)+'/versions/1'
  await page.route(oldPattern,async route=>{started.resolve();await release.promise;await route.continue()})
  await first.click()
  await started.promise
  await page.evaluate(href=>{location.hash=new URL(href,location.origin).hash},secondHref)
  await body.getByText(v2,{exact:true}).waitFor()
  const slowResponse=page.waitForResponse(r=>r.url().endsWith('/versions/1'))
  release.resolve()
  await slowResponse
  await page.unroute(oldPattern)
  assert.equal(await body.textContent(),v2)
  const missingTrace=page.waitForResponse(r=>r.url().endsWith('/api/trace') &&
    r.request().postDataJSON()?.type==='document.read.failed')
  await page.goto(base+'/#/drafts/missing/versions/1')
  await modal.getByText('此版本正文暂不可用',{exact:true}).waitFor()
  assert.equal(await modal.getByRole('button',{name:'朗读此版本'}).count(),0)
  assert.equal((await missingTrace).status(),200)
  assert.ok(state().trace.some(e=>e.type==='document.read.failed' && e.taskId==='missing' && e.revision===1))
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
  assert.deepEqual(errors,[])
  console.log('草稿版本页面通过：旧版和最新版、真实内链、键盘返回焦点、刷新与前进后退、延迟响应、兼容文本、缺失提示和只读状态。')
} finally {
  try { await browser?.close() } finally { await app.stop() }
}
