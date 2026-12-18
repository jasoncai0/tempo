// Verify pending cards render above the chat composer, not in the task sidebar.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../server/main.ts'

const { chromium } = createRequire(import.meta.url)(process.env.VIKI_PLAYWRIGHT || 'playwright')
const workspace = await mkdtemp(join(tmpdir(), 'tempo-ask-position-'))
Object.assign(process.env, {
  PORT: '0',
  VIKI_DB: ':memory:',
  VIKI_STEP_MS: '15',
  OPENAI_API_KEY: '',
  DEEPSEEK_API_KEY: '',
  ARK_API_KEY: '',
  TEMPO_LLM_PROVIDER: 'openai',
  TEMPO_WORKSPACE_DIR: workspace,
})
const app = await startDemo()
let browser
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined })
  const page = await browser.newPage({ viewport: { width: 1350, height: 930 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = 'http://127.0.0.1:' + app.server.address().port
  await page.goto(origin)
  await page.locator('#service-status.online').waitFor()

  await page.locator('#message-input').fill('给小林写一封项目周报，请使用示例项目资料')
  await page.locator('#send-text').click()
  const card = page.getByRole('dialog', { name: '待澄清的问题' }).first()
  await card.waitFor()

  const layout = async () => page.evaluate(() => {
    const pending = document.querySelector('#pending-list')
    const card = pending?.querySelector('.pending-card')
    const composer = document.querySelector('#composer')
    const feed = document.querySelector('#chat-feed')
    if (!pending || !card || !composer || !feed) return null
    const cardRect = card.getBoundingClientRect()
    const pendingRect = pending.getBoundingClientRect()
    const composerRect = composer.getBoundingClientRect()
    const feedRect = feed.getBoundingClientRect()
    return {
      parentClass: pending.parentElement?.className,
      insideTasks: Boolean(document.querySelector('.tasks-panel #pending-list')),
      jumpButton: Boolean(document.querySelector('#pending-jump')),
      cardBottom: cardRect.bottom,
      pendingTop: pendingRect.top,
      composerTop: composerRect.top,
      feedBottom: feedRect.bottom,
    }
  })

  assert.equal(await page.locator('.chat-panel #pending-list .pending-card').count(), 1)
  assert.equal(await page.locator('.tasks-panel #pending-list').count(), 0)
  let position = await layout()
  assert.ok(position)
  assert.match(position.parentClass, /chat-panel/)
  assert.equal(position.insideTasks, false)
  assert.equal(position.jumpButton, false)
  assert.ok(position.pendingTop >= position.feedBottom - 1)
  assert.ok(position.cardBottom <= position.composerTop + 1)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(150)
  position = await layout()
  assert.ok(position)
  assert.ok(position.cardBottom <= position.composerTop + 1)
  assert.equal(await page.locator('.tasks-panel #pending-list').count(), 0)
  assert.deepEqual(errors, [])
  console.log('Chrome Ask User 卡片位置验收通过：位于全局对话输入框上方，不在任务面板内。')
} finally {
  await browser?.close()
  await app.stop()
  await rm(workspace, { recursive: true, force: true })
}
