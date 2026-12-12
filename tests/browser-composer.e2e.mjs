// Real Chrome and assistant state, with controlled HTTP response timing.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {startDemo} from '../server/main.ts'

const {chromium}=createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
Object.assign(process.env,{PORT:'0',VIKI_DB:':memory:',OPENAI_API_KEY:'',VIKI_STEP_MS:'10'})
const app=await startDemo(),origin='http://127.0.0.1:'+app.server.address().port
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH})
  const page=await browser.newPage(),errors=[]
  page.setDefaultTimeout(6000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(origin)
  await page.locator('#service-status.online').waitFor()
  await page.locator('#play-toggle').click()
  const input=page.locator('#message-input'),send=page.locator('#send-text')
  const state=async()=>(await fetch(origin+'/api/state')).json()
  const seen=[]
  let hold=null,failNext=false
  await page.route('**/api/message',async route=>{
    seen.push(route.request().postDataJSON())
    const delay=hold
    if(delay){hold=null;await delay}
    if(failNext){failNext=false;return route.abort()}
    return route.continue()
  })
  const holdRequest=()=>{
    const arrived=page.waitForRequest(req=>req.url()===origin+'/api/message' && req.method()==='POST')
    const {promise,resolve:release}=Promise.withResolvers()
    hold=promise
    return {arrived,release}
  }
  const empty=()=>page.waitForFunction(()=>document.getElementById('message-input').value==='')
  const confirm=()=>page.waitForResponse(r=>r.url()===origin+'/api/message' && r.request().method()==='POST' && r.status()===200)
  const initial=holdRequest(),first='给小林写一封邀请邮件，正文写：请周五参加评审。'
  await input.fill(first);await send.click();await initial.arrived
  try{
    assert.equal(await input.inputValue(),'','点击提交后，等待回执时即可输入下一句')
    await input.fill('下一条保留的文字')
  }finally{initial.release()}
  await page.getByRole('dialog',{name:'待澄清的问题'}).waitFor()
  assert.equal(await input.inputValue(),'下一条保留的文字')
  await page.reload()
  await page.locator('#service-status.online').waitFor()
  assert.equal(await input.inputValue(),'下一条保留的文字')
  const address='friday@example.test'
  await input.fill(address);const answered=confirm();await input.press('Enter');await answered;await empty()
  await page.getByRole('dialog',{name:'待澄清的问题'}).waitFor({state:'detached'})
  assert.ok((await state()).tasks.some(t=>t.recipientEmail===address))
  const retryText='请告诉我有哪些任务'
  await input.fill(retryText);failNext=true;await input.press('Enter')
  await page.locator('#notice-text').getByText(/无法连接/).waitFor()
  assert.equal(await input.inputValue(),retryText)
  const success=confirm();await send.click();await success;await empty()
  const retries=seen.filter(m=>m.text===retryText)
  assert.equal(retries.length,2);assert.equal(retries[0].id,retries[1].id)
  const pending=holdRequest(),previous='请列出我的草稿',next='这是下一条新消息'
  await input.fill(previous);await input.press('Enter');await pending.arrived
  try{await input.fill(next);failNext=true}finally{pending.release()}
  const retry=page.getByRole('button',{name:'重试上一条发言',exact:true})
  await retry.waitFor()
  await page.reload()
  await page.locator('#service-status.online').waitFor()
  await retry.waitFor()
  assert.equal(await input.inputValue(),next)
  const recovered=confirm();await retry.click();await recovered
  await retry.waitFor({state:'hidden'})
  assert.equal(await input.inputValue(),next)
  const delivered=confirm();await send.click();await delivered;await empty()
  const done=await state()
  const restored=seen.filter(m=>m.text===previous)
  assert.equal(restored.length,2);assert.equal(restored[0].id,restored[1].id)
  for(const text of [first,address,retryText,previous,next])assert.equal(done.messages.filter(m=>m.role==='user' && m.text===text).length,1)
  assert.deepEqual(errors,[])
  console.log('Chrome 主输入框通过：点击和回车即时清空，网络失败保留重试，发送期间新输入与刷新保留，纯键盘回答澄清卡。')
}finally{await browser?.close();await app.stop()}
