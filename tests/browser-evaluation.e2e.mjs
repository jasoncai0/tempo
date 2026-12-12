// Run against a fresh in-memory evaluation service. No model or microphone is used.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { startEvaluationServer } from '../server/eval-main.ts'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.VIKI_PLAYWRIGHT || 'playwright')
const app = await startEvaluationServer({port:0, dbFile:':memory:', apiKey:''})
const origin = 'http://127.0.0.1:'+app.port
let browser
try {
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH || undefined})
  const page = await browser.newPage({viewport:{width:1280,height:900}})
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  await page.goto(origin+'/eval')
  const {cases} = await (await fetch(origin+'/api/eval/catalog')).json()
  const selected = ['chat-rewrite','tools-delivery'].map(id => cases.find(item => item.id === id))
  const start = page.getByRole('button',{name:'开始评测',exact:true})
  const history = page.getByLabel('运行记录',{exact:true})
  const count = page.locator('#selected-count')
  await page.getByText('暂无评测记录。',{exact:false}).waitFor()
  await page.waitForFunction(n => document.querySelector('#selected-count').textContent === '已选 '+n+' / '+n+' 项',cases.length)
  assert.equal(await page.getByRole('radio',{name:'在线模型'}).isDisabled(),true)
  assert.equal(await page.locator('.back-link').getAttribute('href'),'/assistant')

  await page.getByRole('button',{name:'清空',exact:true}).click()
  assert.equal(await start.isDisabled(),true)
  const wholeChat = page.getByRole('checkbox',{name:'选择对话分类的全部用例'})
  await wholeChat.check()
  assert.equal(await count.innerText(),'已选 '+cases.filter(item => item.category === 'chat').length+' / '+cases.length+' 项')
  await wholeChat.uncheck()
  for (const [index, label] of ['对话','工具调用'].entries()) {
    await page.locator('.picker-toggle').filter({hasText:label}).click()
    await page.getByRole('checkbox',{name:new RegExp(selected[index].title)}).check()
  }
  assert.equal(await wholeChat.evaluate(input => input.indeterminate),true)
  assert.equal(await count.innerText(),'已选 2 / '+cases.length+' 项')

  async function startAndWait() {
    const created = page.waitForResponse(response => response.url() === origin+'/api/eval/runs' && response.request().method() === 'POST')
    await start.click()
    const response = await created
    assert.equal(response.status(),202)
    const {run} = await response.json()
    await page.waitForFunction(id => document.querySelector('#run-history').value === id &&
      document.querySelector('#run-caption').textContent.includes('已完成'),run.id)
    const data = await (await fetch(origin+'/api/eval/runs/'+run.id)).json()
    assert.equal(await page.locator('#run-score').innerText(),String(Math.round(data.run.score*10)/10))
    assert.equal(await page.locator('.report-case').count(),data.run.results.length)
    return data.run
  }

  const first = await startAndWait()
  assert.deepEqual(first.results.map(result => result.caseId),selected.map(item => item.id))
  assert.equal(await page.locator('#run-progress').innerText(),'2 / 2')
  assert.equal(await page.locator('#category-coverage').innerText(),'覆盖 2 / 4 类')
  assert.equal(await page.locator('#run-critical').innerText(),String(first.criticalFailures))
  const toolResult = first.results.find(result => result.category === 'tools')
  assert.ok(toolResult.checks.length && toolResult.evidence.length)
  const toolRow = page.locator('.report-case').filter({has:page.locator('summary',{hasText:toolResult.title})})
  await toolRow.locator('summary').click()
  assert.equal(await toolRow.locator('.check-item').count(),toolResult.checks.length)
  const firstCheck = toolRow.locator('.check-item').first()
  assert.match(await firstCheck.innerText(),/权重/)
  assert.deepEqual(await firstCheck.locator('dt').allTextContents(),['预期','实际'])
  assert.deepEqual(await firstCheck.locator('dd').allTextContents(),[toolResult.checks[0].expected,toolResult.checks[0].actual])
  assert.ok(await toolRow.getByText('关键项',{exact:true}).count())
  const dialogue = toolRow.locator('.evidence-item').filter({hasText:'实际对话'})
  assert.match(await dialogue.innerText(),/用户/)
  assert.match(await dialogue.innerText(),/助手/)
  assert.ok((await toolRow.locator('.evidence-item').filter({hasText:'实际执行记录'}).innerText()).includes('mailbox.committed'))

  if (process.env.VIKI_SCREENSHOT) {
    await page.evaluate(() => window.scrollTo(0,0))
    await page.screenshot({path:process.env.VIKI_SCREENSHOT})
  }
  await page.setViewportSize({width:360,height:800})
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),'mobile horizontal overflow')
  await page.getByRole('checkbox',{name:new RegExp(selected[1].title)}).uncheck()
  const second = await startAndWait()
  await page.reload()
  await page.waitForFunction(id => document.getElementById('run-history').value === id &&
    document.getElementById('run-caption').textContent.includes('已完成'),second.id)
  await history.selectOption(first.id)
  await page.waitForFunction(() => document.querySelectorAll('.report-case').length === 2)
  assert.equal(await page.locator('#run-score').innerText(),String(Math.round(first.score*10)/10))
  assert.deepEqual(errors,[])
  console.log('Chrome 评测验收通过：分类与用例选择、运行、分数、执行证据、刷新、历史记录及 360px 窄屏。')
} finally {
  await browser?.close()
  await app.stop()
}
