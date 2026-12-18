import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {openTempoStore} from '../server/tempo-store.ts'
import {createTempoIndexer} from '../server/tempo-indexer.ts'
import {createTempoService} from '../server/tempo-service.ts'
import {createTempoHttp} from '../server/tempo-api.ts'
import {createDemoHttp} from '../server/http.ts'
import {createEngine} from '../server/engine.ts'
import {createInbox} from '../server/inbox.ts'

const START = Date.parse('2026-12-18T10:00:00+08:00')

function normalized(values: number[]) {
  const length = Math.hypot(...values) || 1
  return values.map(value => value / length)
}

function fakeEmbedding(text: string) {
  const groups = [
    ['日程', '会议', '开会', '评审', '客户'],
    ['护照', '签证', '出差', '旅行', '出行', '证件', '材料'],
    ['项目', '进度', '延期', '风险', '交付', '拖期'],
    ['发票', '报销', '财务'],
    ['锻炼', '健身', '运动'],
    ['阅读', '学习', '课程'],
    ['提醒', '通知', '闹钟'],
    ['家庭', '孩子', '父母']
  ]
  const vector = groups.map(words => words.filter(word => text.includes(word)).length)
  return normalized(vector.some(Boolean) ? vector : [0, 0, 0, 0, 0, 0, 0, 1])
}

function describe(capability: string, id: string, available: boolean, reason?: string) {
  return {capability, id, model: 'fake', available, ...(reason ? {reason} : {})}
}

function unavailableSpeech(capability: 'stt' | 'tts') {
  return {
    capability, id: 'none', model: '', available: false, reason: '语音入口已关闭',
    describe: () => describe(capability, 'none', false, '语音入口已关闭'),
    async transcribe() { throw new Error('语音识别不可用') },
    async synthesize() { throw new Error('语音合成不可用') }
  }
}

function createFakeEmbedder(): any {
  return {
    capability: 'embedding', id: 'local-fake', model: 'fake-bge', dimension: 8, available: true,
    describe: () => describe('embedding', 'local-fake', true),
    async embed(texts: string[]) { return texts.map(fakeEmbedding) }
  }
}

function createScriptLlm(): any {
  const queue: any[] = []
  return {
    capability: 'llm', id: 'fake', model: 'fake-chat', available: true,
    describe: () => describe('llm', 'fake', true),
    queue,
    async chat() {
      const next = queue.shift()
      return next || {content: '收到。', toolCalls: [], model: 'fake-chat'}
    }
  }
}

function createUnavailableLlm(): any {
  return {
    capability: 'llm', id: 'none', model: '', available: false, reason: '未配置语言模型',
    describe: () => describe('llm', 'none', false, '未配置语言模型'),
    async chat() { throw new Error('语言模型不可用') }
  }
}

function providersFor(embedder: any, llm: any): any {
  const stt = unavailableSpeech('stt')
  const tts = unavailableSpeech('tts')
  return {
    llm, embedding: embedder, stt, tts,
    describe: () => [llm.describe(), embedder.describe(), stt.describe(), tts.describe()]
  }
}

async function createFixture(t: any, options: {embedder?: any; llm?: any; clock?: number} = {}) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  let clock = options.clock ?? START
  const store = openTempoStore(db, {now: () => clock, vectorDimension: 8})
  const embedder = options.embedder || createFakeEmbedder()
  const indexer = createTempoIndexer(store, embedder)
  const llm = options.llm || createUnavailableLlm()
  const service = createTempoService({store, embedder, indexer, llm})
  const providers = providersFor(embedder, llm)
  const notified: any[] = []
  const scheduler = service.scheduler({notify: async reminder => { notified.push(reminder) }, intervalMs: 10000})
  const tempoHttp = createTempoHttp(service, providers, {scheduler})
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    try {
      const handled = await tempoHttp.handle(req, res, url.pathname, url)
      if (!handled) {
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({error: 'not found'}))
      }
    } catch (error: any) {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({error: error?.message || 'test server error'}))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  async function call(path: string, method = 'GET', body?: any) {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : {'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const data = await response.json().catch(() => ({}))
    return {status: response.status, data}
  }
  t.after(async () => {
    scheduler.stop()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
  })
  return {
    store, indexer, service, providers, scheduler, notified, call,
    setClock: (value: number | string) => { clock = typeof value === 'number' ? value : Date.parse(value) }
  }
}

test('local vector index retrieves documents and tasks semantically', async () => {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  const store = openTempoStore(db, {now: () => START, vectorDimension: 8})
  const embedder = createFakeEmbedder()
  const indexer = createTempoIndexer(store, embedder)
  const service = createTempoService({store, embedder, indexer})
  try {
    const document = await store.documents.add({
      name: '出差清单.md',
      data: new TextEncoder().encode('# 出差清单\n需要带护照、签证和转换插头。'),
      mimeType: 'text/markdown'
    })
    await indexer.processPending()
    assert.equal(store.documents.get(document.id).chunkCount, 1)

    // The query has no literal word “护照” or “签证”; the fake embedder puts
    // both the query and the document in the same semantic space.
    const found = await service.search('出差要带什么证件', {type: 'documents'})
    assert.equal(found.mode, 'vector')
    assert.equal(found.documents[0]?.document.id, document.id)
    assert.ok((found.documents[0]?.score || 0) > 0.5)

    const task = store.tasks.create({
      title: '客户交付',
      description: '登录改版可能延期两天',
      dueAt: '2026-12-20T10:00:00+08:00'
    })
    const taskHits = await service.search('哪些工作可能拖期', {type: 'tasks'})
    assert.equal(taskHits.mode, 'vector')
    assert.equal(taskHits.tasks[0]?.task.id, task.id)

    store.documents.remove(document.id)
    const afterDelete = await service.search('出差证件', {type: 'documents'})
    assert.equal(afterDelete.documents.length, 0)
    assert.equal(store.vector.sourceChunks('document', document.id).length, 0)

    store.tasks.update(task.id, {status: 'cancelled'}, task.revision)
    const afterCancel = await service.search('项目延期', {type: 'tasks'})
    assert.equal(afterCancel.tasks.length, 0)
  } finally {
    db.close()
  }
})

test('semantic search degrades to lexical search when the embedder is down', async t => {
  const failing: any = createFakeEmbedder()
  failing.embed = async () => { throw new Error('本地向量服务未启动') }
  const fixture = await createFixture(t, {embedder: failing})
  await fixture.call('/api/tempo/tasks', 'POST', {title: '准备出生证明', description: '去社区服务中心办理'})
  const result = await fixture.call('/api/tempo/search?q=出生证明&type=tasks')
  assert.equal(result.status, 200)
  assert.equal(result.data.mode, 'lexical')
  assert.match(result.data.degraded, /语义检索/)
  assert.equal(result.data.tasks[0].task.title, '准备出生证明')
})

test('Tempo HTTP flow covers calendar CRUD, conflicts, reminders and notifications', async t => {
  const fixture = await createFixture(t)
  const {call} = fixture

  const createdEvent = await call('/api/tempo/calendar', 'POST', {
    title: '客户评审', startAt: '2026-12-19T09:00:00+08:00', endAt: '2026-12-19T10:30:00+08:00', location: '会议室 A'
  })
  assert.equal(createdEvent.status, 201)
  const event = createdEvent.data.event
  assert.equal(event.kind, 'calendar_event')
  assert.equal(event.calendar.location, '会议室 A')

  const conflict = await call('/api/tempo/calendar', 'POST', {
    title: '重叠会议', startAt: '2026-12-19T10:00:00+08:00', endAt: '2026-12-19T11:00:00+08:00'
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.conflicts.length, 1)
  assert.ok(conflict.data.suggestions.length > 0)

  const conflictProbe = await call('/api/tempo/calendar/conflicts?startAt=2026-12-19T10:00:00%2B08:00&endAt=2026-12-19T11:00:00%2B08:00')
  assert.equal(conflictProbe.status, 200)
  assert.equal(conflictProbe.data.conflicts[0].id, event.id)

  const updated = await call(`/api/tempo/tasks/${event.id}`, 'PATCH', {
    expectedRevision: 1, title: '客户评审（改）', startAt: '2026-12-19T09:30:00+08:00', endAt: '2026-12-19T11:00:00+08:00'
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.data.task.title, '客户评审（改）')
  assert.equal(updated.data.task.revision, 2)
  const stale = await call(`/api/tempo/tasks/${event.id}`, 'PATCH', {expectedRevision: 1, title: '旧版本写入'})
  assert.equal(stale.status, 409)
  assert.equal(stale.data.current.revision, 2)

  const calendar = await call('/api/tempo/calendar?from=2026-12-19T00:00:00%2B08:00&to=2026-12-20T00:00:00%2B08:00')
  assert.equal(calendar.data.events[0].title, '客户评审（改）')

  const taskResult = await call('/api/tempo/tasks', 'POST', {
    title: '整理出差材料', description: '准备护照和签证', dueAt: '2026-12-19T18:00:00+08:00', priority: 5
  })
  assert.equal(taskResult.status, 201)
  const task = taskResult.data.task
  const reminderResult = await call('/api/tempo/reminders', 'POST', {
    taskId: task.id, remindAt: '2026-12-18T10:01:00+08:00', message: '记得带护照'
  })
  assert.equal(reminderResult.status, 201)
  const reminder = reminderResult.data.reminder

  fixture.setClock('2026-12-18T10:02:00+08:00')
  const tick = await call('/api/tempo/scheduler/tick', 'POST')
  assert.equal(tick.status, 200)
  assert.equal(tick.data.sent, 1)
  assert.equal(tick.data.due, 1)
  assert.equal(fixture.notified[0].id, reminder.id)

  const state = await call('/api/tempo/state')
  assert.equal(state.data.notifications[0].body, '记得带护照')
  assert.equal(state.data.tasks.find((item: any) => item.id === task.id).reminders[0].status, 'sent')
  const note = state.data.notifications[0]
  const read = await call(`/api/tempo/notifications/${note.id}/read`, 'POST')
  assert.equal(read.status, 200)
  const afterRead = await call('/api/tempo/state')
  assert.ok(afterRead.data.notifications[0].readAt)

  fixture.setClock('2026-12-18T10:03:00+08:00')
  const duplicateTick = await call('/api/tempo/scheduler/tick', 'POST')
  assert.equal(duplicateTick.data.sent, 0)
  assert.equal((await call('/api/tempo/notifications')).data.notifications.length, 1)

  const snoozeTarget = await call('/api/tempo/reminders', 'POST', {
    taskId: task.id, remindAt: '2026-12-18T10:10:00+08:00', message: '稍后再提醒'
  })
  const snoozed = await call(`/api/tempo/reminders/${snoozeTarget.data.reminder.id}/snooze`, 'POST', {minutes: 2})
  assert.equal(snoozed.status, 200)
  assert.equal(snoozed.data.reminder.remindAt, '2026-12-18T02:05:00.000Z')
  const cancelled = await call(`/api/tempo/reminders/${snoozeTarget.data.reminder.id}/cancel`, 'POST')
  assert.equal(cancelled.status, 200)
  fixture.setClock('2026-12-18T10:06:00+08:00')
  const afterCancelTick = await call('/api/tempo/scheduler/tick', 'POST')
  assert.equal(afterCancelTick.data.sent, 0)

  const completed = await call(`/api/tempo/tasks/${task.id}/complete`, 'POST', {expectedRevision: task.revision})
  assert.equal(completed.status, 200)
  assert.equal(completed.data.task.status, 'done')
  const deleted = await call(`/api/tempo/tasks/${task.id}?expectedRevision=${completed.data.task.revision}`, 'DELETE')
  assert.equal(deleted.status, 200)
  const missing = await call(`/api/tempo/tasks/${task.id}`)
  assert.equal(missing.status, 404)

  const deletedEvent = await call(`/api/tempo/tasks/${event.id}?expectedRevision=2`, 'DELETE')
  assert.equal(deletedEvent.status, 200)
  const emptyCalendar = await call('/api/tempo/calendar?from=2026-12-19T00:00:00%2B08:00&to=2026-12-20T00:00:00%2B08:00')
  assert.equal(emptyCalendar.data.events.length, 0)
})

test('Tempo HTTP search indexes documents and the assistant can call search_knowledge', async t => {
  const llm = createScriptLlm()
  const fixture = await createFixture(t, {llm})
  const uploaded = await fixture.call('/api/tempo/documents', 'POST', {
    name: '出差清单.md',
    contentBase64: Buffer.from('# 出差清单\n需要带护照、签证和转换插头。').toString('base64'),
    mimeType: 'text/markdown'
  })
  assert.equal(uploaded.status, 201)
  const search = await fixture.call('/api/tempo/search?q=出差要带什么证件&type=documents')
  assert.equal(search.data.mode, 'vector')
  assert.equal(search.data.documents[0].document.id, uploaded.data.document.id)

  llm.queue.push(
    {content: '', toolCalls: [{id: 'call-1', type: 'function', function: {name: 'search_knowledge', arguments: JSON.stringify({query: '出差要带什么证件'})}}], model: 'fake-chat'},
    {content: '根据文档，需要带护照、签证和转换插头。', toolCalls: [], model: 'fake-chat'}
  )
  const assistant = await fixture.call('/api/tempo/assistant', 'POST', {message: '出差要带什么证件？', history: []})
  assert.equal(assistant.status, 200)
  assert.equal(assistant.data.available, true)
  assert.equal(assistant.data.toolCalls[0].name, 'search_knowledge')
  assert.equal(assistant.data.toolCalls[0].ok, true)
  assert.match(assistant.data.reply, /护照/)
})

test('Tempo features live in the existing workspace page', async t => {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  const inbox = createInbox(db)
  const engine = createEngine({db, emit: () => {}, delayMs: 1})
  const store = openTempoStore(db, {vectorDimension: 8})
  const embedder = createFakeEmbedder()
  const indexer = createTempoIndexer(store, embedder)
  const service = createTempoService({store, embedder, indexer})
  const providers = providersFor(embedder, createUnavailableLlm())
  const tempoHttp = createTempoHttp(service, providers, {scheduler: service.scheduler()})
  const app = createDemoHttp({engine, inbox, handleVoice: async () => false, tempo: tempoHttp})
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await app.close()
    engine.close()
    db.close()
  })
  const base = `http://127.0.0.1:${(app.server.address() as any).port}`
  const page = await fetch(base + '/')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /时伴/)
  assert.match(html, /日历/)
  assert.doesNotMatch(html, /tempo\.js/)
  const removed = await fetch(base + '/tempo')
  assert.equal(removed.status, 404)
  const state = await fetch(base + '/api/tempo/state')
  assert.equal(state.status, 200)
  assert.ok(Array.isArray((await state.json()).providers))
  assert.ok(Array.isArray((await (await fetch(base + '/api/tempo/state')).json()).reminders))
})

test('free-slot queries can expand consecutive candidate starts around busy time', async t => {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  const store = openTempoStore(db, {now: () => START, vectorDimension: 8})
  t.after(() => db.close())
  store.calendar.create({
    title: '已有会议',
    startAt: '2026-12-19T06:00:00.000Z',
    endAt: '2026-12-19T07:00:00.000Z'
  })
  const slots = store.calendar.freeSlots(
    Date.parse('2026-12-19T13:00:00+08:00'),
    Date.parse('2026-12-19T18:00:00+08:00'),
    60, 0, 24, true
  )
  assert.deepEqual(slots.map(slot => [slot.startAt, slot.endAt]), [
    ['2026-12-19T05:00:00.000Z', '2026-12-19T06:00:00.000Z'],
    ['2026-12-19T07:00:00.000Z', '2026-12-19T08:00:00.000Z'],
    ['2026-12-19T08:00:00.000Z', '2026-12-19T09:00:00.000Z'],
    ['2026-12-19T09:00:00.000Z', '2026-12-19T10:00:00.000Z']
  ])
})
