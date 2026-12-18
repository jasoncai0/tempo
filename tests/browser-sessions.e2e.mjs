// Browser acceptance for the multi-session dialog.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startDemo} from '../server/main.ts'

const folder=await mkdtemp(join(tmpdir(),'tempo-browser-sessions-'))
Object.assign(process.env,{
  PORT:'0',
  VIKI_DB:join(folder,'sessions.sqlite'),
  TEMPO_WORKSPACE_DIR:join(folder,'workspace'),
  VIKI_STEP_MS:'20',
  OPENAI_API_KEY:'',DEEPSEEK_API_KEY:'',ARK_API_KEY:'',
  TEMPO_LLM_PROVIDER:'openai',TEMPO_EMBED_PROVIDER:'openai',
  TEMPO_STT_PROVIDER:'none',TEMPO_TTS_PROVIDER:'none',
  TEMPO_SCHEDULER_MS:'3600000'
})
const app=await startDemo()
const base=()=>'http://127.0.0.1:'+app.server.address().port
const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
let browser
try{
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,headless:true})
  const page=await browser.newPage({viewport:{width:1420,height:960}})
  page.setDefaultTimeout(12000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{if(location.protocol==='http:')sessionStorage.setItem('viki.ui.speech','off')})
  await page.goto(base())
  await page.getByText('工作台在线',{exact:true}).waitFor()
  assert.equal(await page.locator('.workspace-grid').evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').filter(Boolean).length),2,'主界面应保持两栏')
  assert.equal(await page.locator('.session-column').count(),0,'会话列表不应占用主界面第三栏')
  const openSessions=async()=>{
    await page.getByRole('button',{name:'会话',exact:true}).click()
    await page.locator('#session-dialog').waitFor({state:'visible'})
  }

  const input=page.getByRole('textbox',{name:'输入文字发言'})
  const send=page.getByRole('button',{name:'提交文字发言',exact:true})
  await input.fill('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。')
  const submitted=page.waitForResponse(r=>r.url().endsWith('/api/message')&&r.request().method()==='POST')
  await send.click()
  assert.equal((await submitted).status(),200)
  await page.locator('#task-list .task-item').filter({hasText:'Maya'}).waitFor()
  await page.waitForFunction(()=>document.querySelectorAll('#chat-feed .message').length>0)
  const initialTitle=(await page.locator('#chat-title').textContent()).trim()
  assert.ok(initialTitle && initialTitle!=='对话','首条用户消息应自动生成会话标题')
  await openSessions()
  assert.equal(await page.locator('#session-list .session-item').count(),1)

  await page.locator('#new-session').click()
  await page.locator('#session-dialog').waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.querySelector('#chat-title')?.textContent?.trim()==='新会话')
  assert.equal(await page.locator('#chat-feed .message').count(),0,'新会话不应显示旧消息')
  assert.equal(await page.locator('#task-list .task-item').count(),0,'新会话不应显示旧会话的任务')
  await openSessions()
  assert.equal(await page.locator('#session-list .session-item').count(),2)
  assert.equal((await page.locator('#session-list').innerText()).includes('null'),false,'无消息会话不应显示 null 占位')
  await page.locator('#close-session-dialog').click()
  await page.locator('#session-dialog').waitFor({state:'hidden'})

  await input.fill('你好')
  const hello=page.waitForResponse(r=>r.url().endsWith('/api/message')&&r.request().method()==='POST')
  await send.click()
  assert.equal((await hello).status(),200)
  await page.locator('#chat-feed .message').filter({hasText:'你好'}).waitFor()
  await page.waitForFunction(()=>document.querySelector('#chat-title')?.textContent?.trim()==='你好')
  assert.ok(await page.locator('#session-list .session-item').filter({hasText:'你好'}).count()>0)

  await openSessions()
  const initialRow=page.locator('#session-list .session-item').filter({hasText:initialTitle}).first()
  await initialRow.locator('.session-open').click()
  await page.locator('#session-dialog').waitFor({state:'hidden'})
  await page.waitForFunction(title=>document.querySelector('#chat-title')?.textContent?.trim()===title,initialTitle)
  assert.ok(await page.locator('#task-list .task-item').filter({hasText:'Maya'}).count()>0,'切回后任务应恢复')
  assert.ok(await page.locator('#chat-feed .message').count()>0)

  await openSessions()
  page.once('dialog',dialog=>dialog.accept('Alpha 计划'))
  await page.getByRole('button',{name:'重命名会话 你好',exact:true}).click()
  await page.locator('#session-list .session-name').filter({hasText:'Alpha 计划'}).waitFor()

  await page.locator('#session-search').fill('Alpha')
  await page.waitForFunction(()=>document.querySelectorAll('#session-list .session-item').length===1)
  assert.equal((await page.locator('#session-list .session-item').textContent()).includes('Alpha 计划'),true)
  await page.locator('#session-search').fill('')
  await page.waitForFunction(()=>document.querySelectorAll('#session-list .session-item').length===2)

  page.once('dialog',dialog=>dialog.accept())
  await page.getByRole('button',{name:'归档会话 Alpha 计划',exact:true}).click()
  await page.waitForFunction(()=>!document.querySelector('#session-list')?.textContent?.includes('Alpha 计划'))
  assert.equal(await page.locator('#session-list .session-item').count(),1)
  await page.getByRole('button',{name:'已归档',exact:true}).click()
  await page.locator('#session-list .session-item').filter({hasText:'Alpha 计划'}).waitFor()

  await page.getByRole('button',{name:'恢复会话 Alpha 计划',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[data-session-tab="active"]')?.getAttribute('aria-pressed')==='true')
  const restored=page.locator('#session-list .session-item').filter({hasText:'Alpha 计划'}).first()
  await restored.locator('.session-open').click()
  await page.locator('#session-dialog').waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.querySelector('#chat-title')?.textContent?.trim()==='Alpha 计划')
  await page.locator('#chat-feed .message').filter({hasText:'你好'}).waitFor()

  await page.reload()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  assert.equal((await page.locator('#chat-title').textContent()).trim(),'Alpha 计划')
  await page.locator('#chat-feed .message').filter({hasText:'你好'}).waitFor()
  assert.equal(await page.locator('#task-list .task-item').count(),0,'刷新后仍停留在任务为空的会话')
  assert.deepEqual(errors,[])
  console.log('浏览器通过：主界面两栏、会话对话框、新会话、任务隔离、会话切换、重命名、搜索、归档、恢复、刷新持久化。')
}finally{
  try{await browser?.close()}finally{
    try{await app.stop()}finally{await rm(folder,{recursive:true,force:true})}
  }
}
