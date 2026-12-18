import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {createEngine} from '../server/engine.ts'
import {openTempoStore} from '../server/tempo-store.ts'
import {calendarGuard} from '../server/calendar.ts'

const NOW = () => Date.parse('2026-12-10T17:00:00Z')

function engineSetup(t: TestContext) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  const engine = createEngine({db, now: NOW, delayMs: 1})
  t.after(() => { engine.close(); db.close() })
  return {db, engine, say: (text: string, extra: any = {}) => engine.submit({id: randomUUID(), text, ...extra})}
}

test('calendar guard classifies past, duplicate, conflict and valid meetings deterministically', () => {
  const plan = {action: 'add' as const, title: '项目评审', date: '2026-12-12', start: {minute: 900, ambiguous: false}, end: {minute: 960, ambiguous: false}}
  const event = {id: 'existing', title: '项目评审', startAt: '2026-12-12T07:00:00.000Z', endAt: '2026-12-12T08:00:00.000Z'}
  assert.equal(calendarGuard(plan, Date.parse('2026-12-12T09:00:00.000Z'), []).status, 'past')
  assert.equal(calendarGuard(plan, NOW(), [event]).status, 'duplicate')
  const conflict = calendarGuard({...plan, title: '另一场会议'}, NOW(), [event])
  assert.equal(conflict.status, 'conflict')
  if (conflict.status === 'conflict') assert.equal(conflict.conflicts[0].id, 'existing')
  assert.equal(calendarGuard({...plan, title: '另一场会议'}, NOW(), [event], {allowConflict: true}).status, 'ok')
})

test('engine chat rejects a duplicate meeting but reminds the user', async t => {
  const h = engineSetup(t)
  await h.say('帮我把明天下午三点到四点的项目评审加到日历')
  assert.equal(h.engine.snapshot().calendarEvents.length, 1)
  await h.say('帮我把明天下午三点到四点的项目评审加到日历')
  const state = h.engine.snapshot()
  assert.equal(state.calendarEvents.length, 1)
  assert.match(state.messages.at(-1)!.text, /已经有相同日程/)
  assert.ok(state.trace.some(event => event.type === 'calendar.duplicate'))
})

test('engine asks before a conflicting calendar addition and can still add after confirmation', async t => {
  const h = engineSetup(t)
  await h.say('帮我把明天下午三点到四点的项目评审加到日历')
  await h.say('帮我把明天下午三点半到四点半的设计讨论加到日历')
  let state = h.engine.snapshot()
  assert.equal(state.calendarEvents.length, 1)
  const question = state.questions.at(-1)!
  assert.equal(question.kind, 'calendar')
  assert.match(question.text, /冲突/)
  h.engine.act({type: 'choose', questionId: question.id, choiceId: question.choices[0].id})
  state = h.engine.snapshot()
  assert.equal(state.calendarEvents.length, 2)
  assert.ok(state.trace.some(event => event.type === 'calendar.conflict'))
  assert.equal(state.trace.filter(event => event.type === 'calendar.conflict').length, 1)
})

test('engine can cancel a conflicting calendar addition', async t => {
  const h = engineSetup(t)
  await h.say('帮我把明天下午三点到四点的项目评审加到日历')
  await h.say('帮我把明天下午三点半到四点半的设计讨论加到日历')
  const question = h.engine.snapshot().questions.at(-1)!
  h.engine.act({type: 'choose', questionId: question.id, choiceId: question.choices[1].id})
  assert.equal(h.engine.snapshot().calendarEvents.length, 1)
  assert.match(h.engine.snapshot().messages.at(-1)!.text, /已取消/)
})

test('Tempo calendar rejects past dates and duplicates and reports engine-calendar conflicts', async t => {
  const h = engineSetup(t)
  await h.say('帮我把明天下午三点到四点的项目评审加到日历')
  const event = h.engine.snapshot().calendarEvents[0]!
  const store = openTempoStore(h.db, {now: NOW, vectorDimension: 8})
  assert.throws(() => store.calendar.create({title: '过期会议', startAt: '2026-12-09T09:00:00+08:00', endAt: '2026-12-09T10:00:00+08:00'}), /已经过去/)
  assert.throws(() => store.calendar.create({title: '项目评审', startAt: event.startAt, endAt: event.endAt}), /相同日程/)
  assert.throws(() => store.calendar.create({title: '外部冲突', startAt: '2026-12-12T15:30:00+08:00', endAt: '2026-12-12T16:30:00+08:00'}), error => {
    assert.equal((error as any).status, 409)
    assert.equal((error as any).conflicts[0].id, event.id)
    assert.equal((error as any).conflicts[0].source, 'engine')
    return true
  })
})
