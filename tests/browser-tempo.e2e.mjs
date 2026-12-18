// Browser UI against isolated Tempo storage. Embedding and LLM are deliberately
// unavailable so the test covers the documented lexical fallback with no network.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startDemo} from '../server/main.ts'

const folder=await mkdtemp(join(tmpdir(),'tempo-browser-'))
Object.assign(process.env,{
  PORT:'0',
  VIKI_DB:join(folder,'tempo.sqlite'),
  VIKI_STEP_MS:'20',
  OPENAI_API_KEY:'',
  TEMPO_LLM_PROVIDER:'openai',
  TEMPO_EMBED_PROVIDER:'openai',
  TEMPO_SCHEDULER_MS:'3600000'
})
let app=await startDemo()
const url=()=>'http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const context=await browser.newContext({timezoneId:'Asia/Shanghai'})
  const page=await context.newPage()
  page.setDefaultTimeout(9000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))

  await page.goto(url()+'/tempo')
  await page.locator('h1').filter({hasText:'时伴'}).waitFor()
  await page.locator('#provider-summary').getByText('语言模型 · openai（未配置）').waitFor()
  await page.locator('#provider-summary').getByText('向量 · openai（未配置）').waitFor()
  await page.locator('#voice-note').getByText('语音入口未启用',{exact:false}).waitFor()

  await page.locator('#task-form input[name=title]').fill('周五前提交预算表')
  await page.locator('#task-form input[name=description]').fill('把部门预算和增长计划汇总后提交')
  await page.getByRole('button',{name:'添加任务'}).click()
  await page.locator('#task-list').getByText('周五前提交预算表',{exact:true}).waitFor()

  const documentPath=join(folder,'策划笔记.md')
  await writeFile(documentPath,'# 策划笔记\n\n季度目标是完成两个客户试点，并整理复盘材料。\n')
  await page.locator('#doc-file').setInputFiles(documentPath)
  await page.getByRole('button',{name:'上传并建立索引'}).click()
  await page.locator('#doc-list').getByText('策划笔记.md',{exact:true}).waitFor()

  await page.locator('#search-form input[name=q]').fill('预算')
  await page.locator('#search-form select[name=type]').selectOption('tasks')
  await page.getByRole('button',{name:'搜索'}).click()
  await page.locator('#search-results').getByText('周五前提交预算表',{exact:true}).waitFor()
  await page.locator('#search-status').getByText('关键词检索',{exact:false}).waitFor()

  await page.locator('#search-form input[name=q]').fill('季度目标')
  await page.locator('#search-form select[name=type]').selectOption('documents')
  await page.getByRole('button',{name:'搜索'}).click()
  await page.locator('#search-results').getByText('策划笔记.md',{exact:true}).waitFor()

  await page.locator('#calendar-form input[name=title]').fill('客户复盘会')
  await page.locator('#calendar-form input[name=location]').fill('会议室 A')
  await page.locator('#calendar-form input[name=startAt]').fill('2026-12-19T10:00')
  await page.locator('#calendar-form input[name=endAt]').fill('2026-12-19T11:00')
  await page.getByRole('button',{name:'添加日程'}).click()
  await page.locator('#calendar-list').getByText('客户复盘会',{exact:true}).waitFor()
  await page.locator('#calendar-msg').getByText('已添加：客户复盘会',{exact:true}).waitFor()

  await page.locator('#calendar-form input[name=title]').fill('冲突会议')
  await page.locator('#calendar-form input[name=startAt]').fill('2026-12-19T10:30')
  await page.locator('#calendar-form input[name=endAt]').fill('2026-12-19T11:30')
  await page.getByRole('button',{name:'添加日程'}).click()
  await page.locator('#calendar-msg').getByText('时间冲突：',{exact:false}).waitFor()
  const suggestion=page.locator('#calendar-msg button').first()
  await suggestion.waitFor()
  assert.ok(await page.locator('#calendar-msg button').count()>0,'冲突时应给出空闲时段建议')

  const task=await page.evaluate(async () => {
    const response=await fetch('/api/tempo/tasks')
    const data=await response.json()
    return data.tasks.find(item=>item.title==='周五前提交预算表')
  })
  assert.ok(task,'任务应可通过 API 读取')
  const remindAt=new Date(Date.now()+400).toISOString()
  const created=await page.evaluate(async ({taskId,remindAt}) => {
    const response=await fetch('/api/tempo/reminders',{
      method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({taskId,remindAt,message:'别忘了提交预算表'})
    })
    return {status:response.status,body:await response.json()}
  },{taskId:task.id,remindAt})
  assert.equal(created.status,201)
  await page.waitForTimeout(700)
  const tick=await page.evaluate(async () => {
    const response=await fetch('/api/tempo/scheduler/tick',{method:'POST'})
    return {status:response.status,body:await response.json()}
  })
  assert.equal(tick.status,200)
  assert.ok(tick.body.sent>=1,'到期提醒应被调度器发出')
  await page.reload()
  await page.locator('h1').filter({hasText:'时伴'}).waitFor()
  await page.locator('#notification-list').getByText('别忘了提交预算表',{exact:true}).waitFor()
  const notification=page.locator('#notification-list .card').filter({hasText:'别忘了提交预算表'})
  await notification.getByRole('button',{name:'标记已读'}).click()
  await notification.getByText('已读',{exact:true}).waitFor()

  await page.reload()
  await page.locator('h1').filter({hasText:'时伴'}).waitFor()
  await page.locator('#task-list').getByText('周五前提交预算表',{exact:true}).waitFor()
  await page.locator('#doc-list').getByText('策划笔记.md',{exact:true}).waitFor()
  await page.locator('#calendar-list').getByText('客户复盘会',{exact:true}).waitFor()
  await page.locator('#notification-list').getByText('别忘了提交预算表',{exact:true}).waitFor()
  await page.locator('#notification-list .card').filter({hasText:'别忘了提交预算表'}).getByText('已读',{exact:true}).waitFor()

  const taskCard=page.locator('#task-list .card').filter({hasText:'周五前提交预算表'})
  await taskCard.getByRole('button',{name:'完成'}).click()
  await taskCard.getByText('已完成',{exact:true}).waitFor()
  await page.locator('#task-list .card').filter({hasText:'周五前提交预算表'}).getByText('已完成',{exact:true}).waitFor()

  assert.deepEqual(errors,[])
  console.log('Tempo 浏览器 E2E 通过：任务创建/检索/完成、文档上传与关键词降级、日程创建与冲突建议、定时提醒与已读、刷新持久化。')
} finally {
  try { await browser?.close() } finally { try { await app.stop() } finally { await rm(folder,{recursive:true,force:true}) } }
}
