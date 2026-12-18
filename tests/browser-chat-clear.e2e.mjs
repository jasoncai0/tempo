// Browser acceptance for clearing the chat without deleting tasks.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startDemo} from '../server/main.ts'

const folder=await mkdtemp(join(tmpdir(),'tempo-browser-clear-'))
Object.assign(process.env,{
  PORT:'0',
  VIKI_DB:join(folder,'clear.sqlite'),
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
  const page=await browser.newPage({viewport:{width:1350,height:930}})
  page.setDefaultTimeout(10000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{if(location.protocol==='http:')sessionStorage.setItem('viki.ui.speech','off')})
  await page.goto(base())
  await page.getByText('工作台在线',{exact:true}).waitFor()
  await page.getByRole('textbox',{name:'输入文字发言'}).fill('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。')
  const submitted=page.waitForResponse(r=>r.url().endsWith('/api/message')&&r.request().method()==='POST')
  await page.getByRole('button',{name:'提交文字发言',exact:true}).click()
  assert.equal((await submitted).status(),200)
  await page.locator('#task-list .task-item').filter({hasText:'Maya'}).getByText('草稿就绪').waitFor()
  await page.waitForFunction(()=>document.querySelectorAll('#chat-feed .message').length>0)
  const before=await page.locator('#chat-feed .message').count()
  assert.ok(before>0,'清空之前应有会话消息')

  page.once('dialog',dialog=>dialog.accept())
  await page.getByRole('button',{name:'清空会话',exact:true}).click()
  await page.waitForFunction(()=>document.querySelectorAll('#chat-feed .message').length===0)
  assert.ok(await page.locator('#task-list .task-item').filter({hasText:'Maya'}).count()>0,'清空会话后任务仍保留')

  await page.reload()
  await page.getByText('工作台在线',{exact:true}).waitFor()
  assert.equal(await page.locator('#chat-feed .message').count(),0,'刷新后会话仍为空')
  assert.ok(await page.locator('#task-list .task-item').filter({hasText:'Maya'}).count()>0,'刷新后任务仍保留')

  await page.getByRole('textbox',{name:'输入文字发言'}).fill('你好')
  const next=page.waitForResponse(r=>r.url().endsWith('/api/message')&&r.request().method()==='POST')
  await page.getByRole('button',{name:'提交文字发言',exact:true}).click()
  assert.equal((await next).status(),200)
  await page.locator('#chat-feed .message').filter({hasText:'你好'}).waitFor()
  assert.deepEqual(errors,[])
  console.log('浏览器通过：清空会话需要确认、清空消息但保留任务、刷新后状态保持、清空后可继续发言。')
}finally{
  try{await browser?.close()}finally{
    try{await app.stop()}finally{await rm(folder,{recursive:true,force:true})}
  }
}
