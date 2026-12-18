// Native Chrome UI against an isolated workbench. The browser uses a different
// time zone to catch any accidental conversion to the viewer's local clock.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startDemo} from '../server/main.ts'

const folder=await mkdtemp(join(tmpdir(),'viki-calendar-'))
Object.assign(process.env,{PORT:'0',VIKI_DB:join(folder,'calendar.sqlite'),TEMPO_WORKSPACE_DIR:join(folder,'workspace'),VIKI_STEP_MS:'20',OPENAI_API_KEY:''})
let app=await startDemo()
const url=()=>'http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const context=await browser.newContext({timezoneId:'America/Chicago'})
  const page=await context.newPage()
  page.setDefaultTimeout(9000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{if(location.protocol==='http:')sessionStorage.setItem('viki.ui.speech','off')})
  await page.goto(url())
  await page.getByText('工作台在线',{exact:true}).waitFor()
  const calendar=page.getByRole('button',{name:'日历',exact:true})
  assert.equal(await calendar.count(),1)
  const modal=page.getByRole('dialog',{name:'日历',exact:true})
  const state=()=>app.engine.snapshot()
  async function say(text,tab=page) {
    const composer=tab.locator('#message-input')
    await composer.fill(text)
    const reply=tab.waitForResponse(r=>r.url().endsWith('/api/message') && r.request().method()==='POST')
    await composer.press('Enter')
    assert.ok((await reply).ok())
    await tab.waitForFunction(()=>document.getElementById('message-input').value==='')
  }
  async function expectEvent(title,start,end) {
    const event=state().calendarEvents.find(event=>event.title===title)
    assert.ok(event,'已保存日程 '+title)
    const day=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric'}).format(new Date(event.startAt))
    const group=modal.locator('section').filter({has:page.getByRole('heading',{name:day,exact:true})})
    const row=group.getByRole('listitem').filter({hasText:title})
    await row.waitFor()
    assert.match(await row.innerText(),new RegExp(start+'.*'+end))
    assert.equal(await row.locator('time').first().getAttribute('datetime'),event.startAt)
    assert.equal(await row.locator('time').last().getAttribute('datetime'),event.endAt)
  }
  await calendar.click()
  await modal.getByText('还没有日程',{exact:true}).waitFor()
  await page.keyboard.press('Escape')
  const before=state()
  await say('帮我把明天下午三点到四点的产品评审加到日历')
  await calendar.click()
  await expectEvent('产品评审','15:00','16:00')
  // Leave the calendar open while another tab adds a second event.
  const writer=await context.newPage()
  await writer.goto(url())
  await writer.getByText('工作台在线',{exact:true}).waitFor()
  await say('帮我把设计讨论加到日历',writer)
  const pending=state()
  assert.equal(pending.calendarEvents.length,1)
  assert.ok(pending.questions.length>0)
  // Answer in the same chat composer, without opening the card.
  await say('后天上午十点到十一点',writer)
  await expectEvent('设计讨论','10:00','11:00')
  assert.equal(await modal.locator('section').count(),2)
  await page.reload()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  await calendar.click()
  await expectEvent('产品评审','15:00','16:00')
  await expectEvent('设计讨论','10:00','11:00')
  assert.equal(state().calendarEvents.length,2)
  assert.deepEqual(state().sent,before.sent)
  assert.deepEqual(state().approvals,before.approvals)
  assert.deepEqual(state().tasks,before.tasks)
  await writer.close()
  await page.goto('about:blank')
  await app.stop()
  app=await startDemo()
  await page.goto(url())
  await page.setViewportSize({width:390,height:844})
  await page.getByText('工作台在线',{exact:true}).waitFor()
  await calendar.click()
  await expectEvent('设计讨论','10:00','11:00')
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  assert.deepEqual(errors,[])
  console.log('Chrome 日历通过：主输入框添加与免点击补时间、打开的日历跨页同步、按上海日期与时刻展示、页面刷新与服务重启保留，任务及已发箱保持原状。')
} finally {
  try { await browser?.close() } finally { try { await app.stop() } finally { await rm(folder,{recursive:true,force:true}) } }
}
