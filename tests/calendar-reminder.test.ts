import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {openTempoStore} from '../server/tempo-store.ts'
import {createTempoService} from '../server/tempo-service.ts'
import {createEngine} from '../server/engine.ts'

const at = (time: string) => Date.parse(time)
const iso = (time: string) => new Date(at(time)).toISOString()

function createScheduler(t: test.TestContext) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  let clock = at('2026-12-18T10:00:00+08:00')
  const store = openTempoStore(db, {now: () => clock, vectorDimension: 8})
  const service = createTempoService({store, embedder: {available: false} as any})
  const notified: any[] = []
  let events: Array<{id: string; title: string; description?: string; startAt: string; endAt: string}> = []
  const scheduler = service.scheduler({
    notify: async reminder => { notified.push(reminder) },
    intervalMs: 10000,
    calendarEvents: () => events
  })
  t.after(() => db.close())
  return {
    store, notified, scheduler,
    setClock: (time: string) => { clock = at(time) },
    setEvents: (next: typeof events) => { events = next }
  }
}

test('对话创建的日历事件在开始前 15 分钟生成一条站内提醒', async t => {
  const fixture = createScheduler(t)
  fixture.setEvents([{
    id: 'cal-meeting', title: '项目评审',
    startAt: iso('2026-12-18T10:30:00+08:00'), endAt: iso('2026-12-18T11:00:00+08:00')
  }])

  await fixture.scheduler.tick()
  assert.equal(fixture.store.calendarReminders.list().length, 1)
  assert.equal(fixture.store.calendarReminders.list()[0].remindAt, iso('2026-12-18T10:15:00+08:00'))

  fixture.setClock('2026-12-18T10:14:59+08:00')
  let result = await fixture.scheduler.tick()
  assert.equal(result.sent, 0)
  assert.equal(fixture.notified.length, 0)

  fixture.setClock('2026-12-18T10:15:00+08:00')
  result = await fixture.scheduler.tick()
  assert.equal(result.sent, 1)
  assert.equal(fixture.notified.length, 1)
  assert.equal(fixture.notified[0].eventId, 'cal-meeting')
  assert.match(fixture.notified[0].message, /项目评审/)

  const notifications = fixture.store.reminders.notifications()
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title, '时伴提醒')
  assert.equal(notifications[0].taskId, null)
  assert.match(notifications[0].body, /项目评审/)

  result = await fixture.scheduler.tick()
  assert.equal(result.sent, 0)
  assert.equal(fixture.notified.length, 1)
  assert.equal(fixture.store.reminders.notifications().length, 1)
})

test('已经开始的会议补发进行中提醒，已经结束的会议不补发', async t => {
  const fixture = createScheduler(t)
  fixture.setClock('2026-12-18T10:45:00+08:00')
  fixture.setEvents([
    {
      id: 'cal-ongoing', title: '客户沟通',
      startAt: iso('2026-12-18T10:30:00+08:00'), endAt: iso('2026-12-18T11:00:00+08:00')
    },
    {
      id: 'cal-ended', title: '旧会议',
      startAt: iso('2026-12-18T09:00:00+08:00'), endAt: iso('2026-12-18T09:30:00+08:00')
    }
  ])

  const result = await fixture.scheduler.tick()
  assert.equal(result.sent, 1)
  assert.equal(fixture.store.calendarReminders.list().length, 1)
  assert.equal(fixture.store.calendarReminders.list()[0].eventId, 'cal-ongoing')
  assert.equal(fixture.store.calendarReminders.list()[0].remindAt, iso('2026-12-18T10:45:00+08:00'))
  assert.match(fixture.notified[0].message, /正在进行/)
  assert.equal(fixture.store.reminders.notifications().length, 1)
})

test('对话创建的会议通过 engine snapshot 接入同一个提醒调度器', async t => {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  let clock = at('2026-12-18T10:00:00+08:00')
  const engine = createEngine({db, now: () => clock, delayMs: 1})
  const store = openTempoStore(db, {now: () => clock, vectorDimension: 8})
  const service = createTempoService({store, embedder: {available: false} as any})
  const notified: any[] = []
  const scheduler = service.scheduler({
    notify: async reminder => { notified.push(reminder) },
    calendarEvents: () => engine.snapshot().calendarEvents
  })
  t.after(() => { engine.close(); db.close() })

  await engine.submit({id: 'create-meeting', text: '帮我把2026年12月18日 10:30 的项目评审加到日历'})
  assert.equal(engine.snapshot().calendarEvents.length, 1)

  clock = at('2026-12-18T10:15:00+08:00')
  const result = await scheduler.tick()
  assert.equal(result.sent, 1)
  assert.equal(notified.length, 1)
  assert.match(notified[0].message, /项目评审/)
})

test('日程内容和标题一起进入提醒正文', async t => {
  const fixture = createScheduler(t)
  fixture.setEvents([{
    id: 'cal-content', title: '会议', description: '测试提醒功能',
    startAt: iso('2026-12-18T10:30:00+08:00'), endAt: iso('2026-12-18T11:00:00+08:00')
  }])
  fixture.setClock('2026-12-18T10:15:00+08:00')
  const result = await fixture.scheduler.tick()
  assert.equal(result.sent, 1)
  assert.match(fixture.notified[0].message, /《会议》/)
  assert.match(fixture.notified[0].message, /测试提醒功能/)
  assert.match(fixture.store.reminders.notifications()[0].body, /测试提醒功能/)
})
