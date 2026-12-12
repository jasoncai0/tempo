import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {startDemo} from '../server/main.ts'

Object.assign(process.env,{OPENAI_API_KEY:'',VIKI_DB:':memory:',PORT:'0',VIKI_STEP_MS:'10'})
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
async function verify(action,otherPage=false) {
  const app=await startDemo()
  const origin='http://127.0.0.1:'+app.server.address().port
  const context=await browser.newContext()
  await context.addInitScript(()=>sessionStorage.setItem('viki.ui.speech','off'))
  const page=await context.newPage()
  async function open(tab) {
    await tab.goto(origin)
    await tab.locator('#service-status.online').waitFor()
  }
  async function say(tab,text) {
    await tab.locator('#message-input').fill(text)
    const response=tab.waitForResponse(r=>r.url().endsWith('/api/message') && r.request().postDataJSON()?.text===text)
    await tab.locator('#send-text').click()
    assert.equal((await response).status(),200)
  }
  try {
    await open(page)
    await say(page,'给 Maya 写一封邮件，正文写：请周三参加评审。')
    const links=page.locator('#chat-feed .draft-link')
    await links.first().waitFor()
    await say(page,'另外给 Leo 写一封邮件，正文写：请周五参加评审。')
    await links.nth(1).waitFor()
    await links.first().click()
    await page.locator('#tool-dialog .mail-body').waitFor()
    await page.locator('#close-dialog').click()
    await page.locator('#tool-dialog').waitFor({state:'hidden'})
    const actor=otherPage ? await context.newPage() : page
    if (otherPage) await open(actor)
    if (action==='输入期间切换') {
      const box=page.locator('#message-input')
      await box.fill('确认发')
      await page.locator('#task-list .task-item').filter({hasText:'leo@example.test'}).locator('.task-focus').click()
      await box.press('End')
      await box.pressSequentially('送')
      await page.locator('#send-text').click()
      await page.locator('#notice-text').getByText(/草稿.*变更|选择.*更改/).waitFor({timeout:2000})
      assert.equal(app.engine.snapshot().sent.length,0)
    } else await say(actor,action)
    const snapshot=app.engine.snapshot()
    const leo=snapshot.tasks.find(t=>t.recipient==='Leo')
    const maya=snapshot.tasks.find(t=>t.recipient==='Maya')
    assert.equal(snapshot.focusTaskId,leo.id)
    if (action==='发给 Leo') {
      await page.locator('[data-approve]').waitFor()
      assert.equal(snapshot.approvals[0].taskId,leo.id)
    }
    await say(page,'确认发送')
    await page.waitForFunction(()=>document.querySelector('#mail-count').textContent==='1',null,{timeout:3500})
    const [mail]=app.engine.snapshot().sent
    assert.equal(mail.taskId,otherPage ? maya.id : leo.id)
    assert.equal(mail.body,otherPage ? maya.body : leo.body)
  } finally { await context.close();await app.stop() }
}
try {
  await verify('切到给 Leo 的那封邮件')
  await verify('发给 Leo')
  await verify('切到给 Leo 的那封邮件',true)
  await verify('输入期间切换')
  console.log('Chrome 已验证本页切换任务、主动发起发送预览以及另一页切换焦点时的投递对象。')
} finally { await browser.close() }
