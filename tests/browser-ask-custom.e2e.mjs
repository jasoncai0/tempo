// Verify card-scoped free text on the normal assistant page, with an isolated mailbox.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { startDemo } from '../server/main.ts'

const { chromium } = createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
process.env.PORT='0'
process.env.VIKI_DB=':memory:'
process.env.VIKI_STEP_MS='15'
delete process.env.OPENAI_API_KEY
const app=await startDemo()
let browser
try {
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const page=await browser.newPage()
  page.setDefaultTimeout(7000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  const origin='http://127.0.0.1:'+app.server.address().port
  await page.goto(origin)
  await page.locator('#service-status.online').waitFor()
  await page.locator('#play-toggle').click()
  const state=async()=>(await fetch(origin+'/api/state')).json()
  const input=page.locator('#message-input')
  async function compose(text) {
    await input.fill(text)
    const sent=page.waitForResponse(res=>res.url()===origin+'/api/message' && res.request().method()==='POST')
    await page.locator('#send-text').click()
    const response=await sent
    assert.equal(response.status(),200)
    return response.request().postDataJSON()
  }

  await compose('给小林写一封项目周报，请使用示例项目资料')
  const cards=page.getByRole('dialog',{name:'待澄清的问题'})
  const firstInput=cards.first().getByRole('textbox',{name:'其他答案'})
  const firstAddress='author@example.test'
  await firstInput.fill(firstAddress)
  const original=(await state()).questions[0].id
  // A second user adds another real question while the first editor has focus.
  const create=await fetch(origin+'/api/message',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:crypto.randomUUID(),text:'另外给小林写一封项目邀请邮件，正文写：邀请你周五参加评审。',mode:'typed'})})
  assert.equal(create.status,200)
  await page.waitForFunction(()=>document.querySelectorAll('form[data-answer-for]').length===2)
  assert.equal(await firstInput.inputValue(),firstAddress)
  assert.equal(await firstInput.evaluate(node=>node===document.activeElement),true)
  const latest=(await state()).questions.at(-1).id
  assert.notEqual(original,latest)
  const ambiguous=await compose('第一项')
  assert.ok(!ambiguous.questionId,'全局文本不能默认绑定到第二张卡')
  assert.equal((await state()).questions.length,2)

  const first=page.locator('form[data-answer-for="'+original+'"]')
  const second=page.locator('form[data-answer-for="'+latest+'"]')
  await second.getByRole('textbox',{name:'其他答案'}).fill('暂时保留的输入')
  const payloads=[]
  let failOnce=true
  await page.route('**/api/message',async route=>{
    const body=route.request().postDataJSON()
    if(body.answerMode==='custom'){
      payloads.push(body)
      if(failOnce){
        failOnce=false
        await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'暂时无法提交'})})
        return
      }
    }
    await route.continue()
  })
  const submit=first.getByRole('button',{name:'提交答案'})
  await submit.click()
  await first.getByText('暂时无法提交').waitFor()
  assert.equal(await first.getByRole('textbox',{name:'其他答案'}).inputValue(),firstAddress)
  await submit.click()
  await first.waitFor({state:'detached'})
  assert.equal(payloads.length,2)
  assert.equal(payloads[0].id,payloads[1].id)
  assert.equal(payloads[0].questionId,original)
  assert.equal(payloads[0].mode,'typed')
  assert.equal(await second.getByRole('textbox',{name:'其他答案'}).inputValue(),'暂时保留的输入')
  await second.getByRole('textbox',{name:'其他答案'}).fill('')
  const secondAddress='reviewer@example.test'
  const global=await compose(secondAddress)
  assert.ok(!global.questionId || global.questionId===latest)
  await cards.waitFor({state:'detached'})
  const done=await state()
  assert.equal(done.questions.length,0)
  assert.equal(done.messages.filter(m=>m.id===payloads[0].id).length,1)
  assert.ok(done.tasks.some(t=>t.recipientEmail===firstAddress && t.subject.includes('周报')))
  assert.ok(done.tasks.some(t=>t.recipientEmail===secondAddress && t.subject.includes('邀请')))
  assert.equal(done.sent.length,0)
  assert.deepEqual(errors,[])
  console.log('Chrome 澄清卡验收通过：独立草稿、多卡全局回答、重试复用编号及单卡全局直答。')
} finally {
  await browser?.close()
  await app.stop()
}
