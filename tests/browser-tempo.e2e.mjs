// Browser UI against the original workbench. Providers are deliberately
// unavailable so this covers the local lexical fallback without network access.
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
  TEMPO_WORKSPACE_DIR:join(folder,'workspace'),
  VIKI_STEP_MS:'20',
  OPENAI_API_KEY:'',
  DEEPSEEK_API_KEY:'',
  ARK_API_KEY:'',
  TEMPO_LLM_PROVIDER:'openai',
  TEMPO_EMBED_PROVIDER:'openai',
  TEMPO_STT_PROVIDER:'none',
  TEMPO_TTS_PROVIDER:'none',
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
  await page.addInitScript(()=>{if(location.protocol==='http:')sessionStorage.setItem('viki.ui.speech','off')})

  await page.goto(url())
  await page.locator('h1').filter({hasText:'语音工作台'}).waitFor()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  assert.equal((await page.request.get(url()+'/tempo')).status(),404)

  await page.getByRole('button',{name:'供应商',exact:true}).click()
  const providers=page.getByRole('dialog',{name:'供应商',exact:true})
  await providers.getByText('语言模型',{exact:true}).waitFor()
  const llmCard=providers.locator('.tempo-provider-card').filter({hasText:'语言模型'})
  await llmCard.getByText('不可用',{exact:true}).waitFor()
  await providers.getByRole('button',{name:'打开火山语音控制台（申请语音 Key）'}).waitFor()
  await page.evaluate(()=>{
    window.__volcOpened=[]
    window.open=(openUrl)=>{window.__volcOpened.push(String(openUrl));return null}
  })
  await providers.getByRole('button',{name:'打开火山语音控制台（申请语音 Key）'}).click()
  assert.equal(await page.evaluate(()=>window.__volcOpened[0]),
    'https://console.volcengine.com/speech/new/setting/apikeys?projectName=default')
  await page.locator('#close-dialog').click()

  await page.getByRole('button',{name:'日历',exact:true}).click()
  const modal=page.getByRole('dialog',{name:'日历',exact:true})
  await modal.getByText('还没有日程',{exact:true}).waitFor()
  const form=()=>modal.locator('form.tempo-form')

  await form().locator('input[name=title]').fill('周五前提交预算表')
  await form().locator('select[name=kind]').selectOption('general')
  await form().locator('textarea[name=description]').fill('把部门预算和增长计划汇总后提交')
  await form().getByRole('button',{name:'创建',exact:true}).click()
  await modal.locator('.tempo-items .tempo-item').filter({hasText:'周五前提交预算表'}).waitFor()

  const search=modal.locator('form.tempo-search')
  await search.locator('input[name=q]').fill('预算')
  await search.getByRole('button',{name:'搜索',exact:true}).click()
  await modal.locator('.tempo-search-result').getByText('关键词检索：预算',{exact:true}).waitFor()
  await modal.locator('.tempo-search-result').getByText('周五前提交预算表',{exact:true}).waitFor()

  const documentPath=join(folder,'策划笔记.md')
  await writeFile(documentPath,'# 策划笔记\n\n季度目标是完成两个客户试点，并整理复盘材料。\n')
  await modal.locator('.tempo-upload input[type=file]').setInputFiles(documentPath)
  await modal.getByRole('button',{name:'上传文档',exact:true}).click()
  await modal.locator('.tempo-documents').getByText('策划笔记.md',{exact:true}).waitFor()

  await form().locator('input[name=title]').fill('客户复盘会')
  await form().locator('input[name=startAt]').fill('2026-12-19T10:00')
  await form().locator('input[name=endAt]').fill('2026-12-19T11:00')
  await form().locator('input[name=location]').fill('会议室 A')
  await form().getByRole('button',{name:'创建',exact:true}).click()
  await modal.locator('.tempo-items .tempo-item').filter({hasText:'客户复盘会'}).waitFor()

  await form().locator('input[name=title]').fill('冲突会议')
  await form().locator('input[name=startAt]').fill('2026-12-19T10:30')
  await form().locator('input[name=endAt]').fill('2026-12-19T11:30')
  await form().getByRole('button',{name:'创建',exact:true}).click()
  await page.locator('#dialog-notice').getByText('这个时间与已有日程冲突',{exact:false}).waitFor()
  await page.locator('#dialog-notice').getByText('建议时段：',{exact:false}).waitFor()
  assert.equal(await page.evaluate(async()=>{
    const data=await (await fetch('/api/tempo/tasks')).json()
    return data.tasks.some(task=>task.title==='冲突会议')
  }),false)

  const task=await page.evaluate(async()=>{
    const response=await fetch('/api/tempo/tasks')
    const data=await response.json()
    return data.tasks.find(item=>item.title==='周五前提交预算表')
  })
  assert.ok(task,'任务应可通过 API 读取')
  const remindAt=new Date(Date.now()+400).toISOString()
  const created=await page.evaluate(async({taskId,remindAt})=>{
    const response=await fetch('/api/tempo/reminders',{
      method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({taskId,remindAt,message:'别忘了提交预算表'})
    })
    return {status:response.status,body:await response.json()}
  },{taskId:task.id,remindAt})
  assert.equal(created.status,201)
  await page.waitForTimeout(700)
  const tick=await page.evaluate(async()=>{
    const response=await fetch('/api/tempo/scheduler/tick',{method:'POST'})
    return {status:response.status,body:await response.json()}
  })
  assert.equal(tick.status,200)
  assert.ok(tick.body.sent>=1,'到期提醒应被调度器发出')

  await page.reload()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  await page.getByRole('button',{name:'日历',exact:true}).click()
  const reopened=page.getByRole('dialog',{name:'日历',exact:true})
  const notification=reopened.locator('.tempo-notification').filter({hasText:'别忘了提交预算表'})
  await notification.getByRole('button',{name:'标为已读',exact:true}).click()
  await notification.getByText('已读',{exact:true}).waitFor()

  await page.reload()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  await page.getByRole('button',{name:'日历',exact:true}).click()
  const persisted=page.getByRole('dialog',{name:'日历',exact:true})
  await persisted.locator('.tempo-items .tempo-item').filter({hasText:'周五前提交预算表'}).waitFor()
  await persisted.locator('.tempo-documents').getByText('策划笔记.md',{exact:true}).waitFor()
  await persisted.locator('.tempo-items .tempo-item').filter({hasText:'客户复盘会'}).waitFor()
  await persisted.locator('.tempo-notification').filter({hasText:'别忘了提交预算表'}).getByText('已读',{exact:true}).waitFor()

  const taskCard=persisted.locator('.tempo-item').filter({hasText:'周五前提交预算表'})
  await taskCard.getByRole('button',{name:'完成',exact:true}).click()
  await persisted.locator('.tempo-item').filter({hasText:'周五前提交预算表'}).getByText('已完成',{exact:true}).waitFor()

  assert.deepEqual(errors,[])
  console.log('Tempo 浏览器 E2E 通过：原工作台品牌与供应商面板、任务创建/检索/完成、文档上传与关键词降级、日程创建与冲突建议、定时提醒与已读、刷新持久化。')
} finally {
  try { await browser?.close() } finally { try { await app.stop() } finally { await rm(folder,{recursive:true,force:true}) } }
}
