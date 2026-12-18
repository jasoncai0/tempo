import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createEngine } from '../server/engine.ts'

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:')
  const open = () => createEngine({ db, delayMs: 2, ...options })
  let engine = open()
  t.after(() => { engine.close(); db.close() })
  return {
    get engine() { return engine },
    restart() { engine.close(); engine = open() },
    state: () => engine.snapshot(),
    say: (text, id = randomUUID()) => engine.submit({ id, text }),
    action: (type, fields = {}) => engine.act({ type, ...fields }),
    async until(pred) {
      const end = Date.now() + 4000
      while (!pred(engine.snapshot()) && Date.now() < end) await sleep(3)
      const s = engine.snapshot()
      assert.ok(pred(s), JSON.stringify({ tasks: s.tasks.map(x => [x.status, x.subject]), messages: s.messages.slice(-2), sessions: s.sessions }))
      return s
    },
  }
}

test('sessions isolate messages, tasks and pending cards', async t => {
  const h = setup(t)
  await h.say('给 Maya 写一封进展邮件，请使用示例项目资料。')
  const first = await h.until(s => s.tasks.length === 1 && s.tasks[0].status === 'draft')
  assert.equal(first.sessionId, 'global')
  await h.action('requestSend', { taskId: first.tasks[0].id })
  assert.equal(h.state().approvals.length, 1)

  const firstSession = h.state().sessionId
  await h.action('newSession')
  const fresh = h.state()
  assert.notEqual(fresh.sessionId, firstSession)
  assert.equal(fresh.messages.length, 0)
  assert.equal(fresh.tasks.length, 0)
  assert.equal(fresh.approvals.length, 0)
  assert.equal(fresh.questions.length, 0)

  await h.say('你好')
  const second = await h.until(s => s.messages.some(m => m.text === '你好'))
  assert.match(second.sessions.find(s => s.id === second.sessionId).title, /你好/)

  await h.action('selectSession', { sessionId: firstSession })
  const restored = h.state()
  assert.equal(restored.sessionId, firstSession)
  assert.equal(restored.tasks.length, 1)
  assert.equal(restored.approvals.length, 1)
  assert.ok(restored.messages.length > 0)
})

test('session rename, archive, restore and active selection survive restart', async t => {
  const h = setup(t)
  const first = h.state().sessionId
  await h.action('renameSession', { sessionId: first, title: '项目 A' })
  assert.equal(h.state().sessions.find(s => s.id === first).title, '项目 A')
  assert.equal(h.state().sessions.find(s => s.id === first).titleSource, 'user')

  await h.action('newSession')
  const second = h.state().sessionId
  assert.notEqual(second, first)
  await h.say('第二个会话')
  await h.until(s => s.messages.some(m => m.text === '第二个会话'))
  await h.action('renameSession', { sessionId: second, title: '客户 B' })

  await h.action('archiveSession', { sessionId: second })
  const archived = h.state()
  assert.equal(archived.sessionId, first)
  assert.ok(archived.sessions.find(s => s.id === second).archivedAt)
  await assert.rejects(() => h.action('selectSession', { sessionId: second }), /归档/)

  await h.action('unarchiveSession', { sessionId: second })
  await h.action('selectSession', { sessionId: second })
  assert.equal(h.state().sessionId, second)
  h.restart()
  const reopened = h.state()
  assert.equal(reopened.sessionId, second)
  assert.equal(reopened.sessions.find(s => s.id === second).title, '客户 B')
  assert.equal(reopened.sessions.find(s => s.id === second).titleSource, 'user')
})

test('clearConversation only clears the active session', async t => {
  const h = setup(t)
  await h.say('第一段会话')
  await h.until(s => s.messages.some(m => m.text === '第一段会话'))
  const first = h.state().sessionId

  await h.action('newSession')
  await h.say('第二段会话')
  await h.until(s => s.messages.some(m => m.text === '第二段会话'))
  await h.action('clearConversation')
  assert.equal(h.state().messages.length, 0)

  await h.action('selectSession', { sessionId: first })
  assert.ok(h.state().messages.some(m => m.text === '第一段会话'))
})
