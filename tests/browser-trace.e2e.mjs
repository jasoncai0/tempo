// Browser acceptance for the call-tree view in the original workspace.
// Providers are unavailable; rules exercise routing, the task step and its tool spans.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startDemo} from '../server/main.ts'

const folder=await mkdtemp(join(tmpdir(),'tempo-browser-trace-'))
Object.assign(process.env,{
  PORT:'0',
  VIKI_DB:join(folder,'trace.sqlite'),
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

  let trace
  for(let tries=0;tries<100;tries+=1){
    const roots=await (await page.request.get(base()+'/api/traces?limit=50')).json()
    const root=roots.traces.find(item=>item.name.includes('用户轮次')&&item.spanCount>=2)
    if(root){
      const detail=await (await page.request.get(base()+'/api/traces/'+encodeURIComponent(root.id))).json()
      const step=detail.spans.find(span=>span.name.startsWith('任务步骤'))
      if(step){
        assert.equal(step.parentId,root.id,'task step must be a child of the user turn')
        assert.ok(detail.spans.some(span=>span.parentId===step.id),'task step must contain tool spans')
        trace=detail
        break
      }
    }
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  assert.ok(trace,'user turn trace with task step did not appear')

  await page.locator('[data-panel="trace"]').click()
  const dialog=page.getByRole('dialog',{name:'执行记录',exact:true})
  await dialog.getByText('用户消息',{exact:true}).waitFor()
  await dialog.getByText('调用树',{exact:true}).waitFor()
  assert.equal(await dialog.locator('.trace-panel').evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').filter(Boolean).length),3,'执行记录应显示为三栏')
  assert.ok(await dialog.locator('.trace-turns .trace-root').count()>0,'第一栏应列出用户消息')
  assert.ok(await dialog.locator('.trace-tree .trace-node').count()>0,'第二栏应显示调用树')
  assert.ok(await dialog.locator('.trace-request .trace-right').count()>0,'第三栏应显示请求详情')
  const root= dialog.locator('.trace-root').filter({hasText:'用户轮次'}).first()
  await root.waitFor()
  if(await root.getAttribute('aria-pressed')!=='true') await root.click()
  const loopLabel=dialog.locator('.trace-label').filter({hasText:'ReAct Loop'}).first()
  await loopLabel.waitFor()
  const rootNode=dialog.locator('.trace-node').filter({hasText:'用户轮次'}).first()
  const loopNode=dialog.locator('.trace-node[data-kind="loop"]').first()
  await loopNode.locator(':scope > .trace-node-row.selected').waitFor()
  const stepLabel=loopNode.locator('.trace-label').filter({hasText:'任务步骤'}).first()
  await stepLabel.waitFor()
  assert.equal(await rootNode.locator(':scope > .trace-node[data-kind="step"]').count(),0,'step must be grouped inside ReAct Loop')
  await loopLabel.click()
  await dialog.locator('.trace-detail-title').filter({hasText:'ReAct Loop'}).waitFor()
  assert.match(await dialog.locator('.trace-right').innerText(), /请求消息体[\s\S]+任务步骤/)
  await stepLabel.click()
  await dialog.locator('.trace-detail-title').filter({hasText:'任务步骤'}).waitFor()
  assert.match(await dialog.locator('.trace-right').innerText(), /请求消息体[\s\S]+响应/)
  assert.equal(await dialog.locator('.trace-root').filter({hasText:'任务步骤'}).count(),0,'step must not be a root')

  const before=await dialog.locator('.trace-node').count()
  const toggle=dialog.locator('.trace-toggle:not([disabled])').first()
  await toggle.click()
  await page.waitForFunction(count=>document.querySelectorAll('#tool-dialog .trace-node').length<count,before)
  await dialog.locator('.trace-toggle:not([disabled])').first().click()
  await page.waitForFunction(count=>document.querySelectorAll('#tool-dialog .trace-node').length>=count,before)

  await dialog.locator('.trace-events .trace-item').first().waitFor()
  const eventText=await dialog.locator('.trace-events').innerText()
  assert.match(eventText,/用户轮次|已提交|任务步骤|工具|task\./)
  await dialog.getByRole('button',{name:'关闭窗口',exact:true}).click()
  assert.deepEqual(errors,[])
  console.log('浏览器通过：执行记录三栏（用户消息/调用树/请求消息体）、根因展开折叠、节点详情、用户轮次-任务步骤-工具嵌套；事件记录保留。')
}finally{
  try{await browser?.close()}finally{
    try{await app.stop()}finally{await rm(folder,{recursive:true,force:true})}
  }
}
