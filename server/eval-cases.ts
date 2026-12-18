import {createInbox as createVoiceInbox} from '../public/voice-inbox.js'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openCase, check, type CaseOptions, type Check, type Evidence, type Fixture, type State } from './eval-fixture.ts'
import { openTempoStore } from './tempo-store.ts'
import { createTempoIndexer } from './tempo-indexer.ts'
import { createTempoService } from './tempo-service.ts'
import { openTraceStore, createTracer } from './trace.ts'
import type { EmbeddingProvider } from './tempo-providers.ts'

const mayaReport = '请用示例项目资料，给 Maya 写一封项目周报'
const leoInvite = '另外给 Leo 写一封项目邀请邮件，正文：邀请你周五参加评审。'
const progressFact = (body = '') => /登录.{0,8}改版/.test(body)
const riskFact = (body = '') => /翻译审校.{0,10}(可能|预计|或).{0,8}(推迟|延[期迟]|推后).{0,5}(两|2)天/.test(body)
const summary = (t:any) => t && {recipient:t.recipient,revision:t.revision,status:t.status,scope:t.scope,body:t.body}
const latestCard = (h:Fixture,id?:string) => h.state().approvals.find(a => a.taskId === id)
const mutations = (s:State) => ({
  drafts:s.tasks.map(t => [t.id,t.revision,t.status,t.body]), questions:s.questions.map(q => q.id),
  approvals:s.approvals.map(a => a.id), sent:s.sent.map(m => m.id),
  memories:s.memories.map(m => [m.id,m.revision])
})
const same = (a:unknown,b:unknown) => JSON.stringify(a) === JSON.stringify(b)
function noEffects(before:State, after:State, weight:number) {
  return check('聊天没有改动任务、记忆或邮箱',weight,true,same(mutations(before),mutations(after)),
    '草稿、澄清、审批、记忆和已发箱与发言前相同',{before:mutations(before),after:mutations(after)})
}

function evalEmbedding(text: string) {
  const groups = [
    ['日程', '会议', '开会', '评审', '客户'],
    ['护照', '签证', '出差', '旅行', '出行', '证件', '材料'],
    ['项目', '进度', '延期', '风险', '交付', '翻译', '审校'],
    ['发票', '报销', '财务'],
  ]
  const vector = groups.map(words => words.filter(word => text.includes(word)).length)
  const length = Math.hypot(...vector) || 1
  return vector.map(value => value / length)
}

function evalEmbedder(): EmbeddingProvider {
  return {
    capability: 'embedding', id: 'eval-fake', model: 'eval-fake', dimension: 4, available: true,
    describe: () => ({capability: 'embedding', id: 'eval-fake', model: 'eval-fake', available: true}),
    embed: async texts => texts.map(evalEmbedding)
  }
}

function unavailableEmbedder(): EmbeddingProvider {
  return {
    capability: 'embedding', id: 'none', model: '', dimension: 4, available: false, reason: '评测不启用向量',
    describe: () => ({capability: 'embedding', id: 'none', model: '', available: false, reason: '评测不启用向量'}),
    embed: async () => { throw new Error('评测不启用向量') }
  }
}

function directDialogue(record:(entry:Evidence)=>void, user:string, assistant:string) {
  record({kind: 'dialogue', label: '直接能力评测', text: `用户：${user}\n助手：${assistant}`})
}

async function vectorSearchCase(_h:Fixture, record:(entry:Evidence)=>void) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  try {
    const clock = Date.parse('2026-12-18T10:00:00+08:00')
    const store = openTempoStore(db, {now: () => clock, vectorDimension: 4})
    const embedder = evalEmbedder()
    const indexer = createTempoIndexer(store, embedder)
    const service = createTempoService({store, embedder, indexer})
    const task = store.tasks.create({title: '出差材料准备', description: '补齐护照、签证和照片'})
    const document = await store.documents.add({
      name: '项目周报.md',
      mimeType: 'text/markdown',
      data: new TextEncoder().encode('# 项目周报\n登录改版进展；翻译审校存在风险，可能推迟两天。')
    })
    await indexer.waitForSource('task', task.id)
    await indexer.waitForSource('document', document.id)
    const foundTask = await service.search('签证出差材料', {type: 'tasks', limit: 5})
    const foundDocument = await service.search('翻译审校风险', {type: 'documents', limit: 5})
    directDialogue(record, '帮我找旅行社需要的材料和项目周报里的风险', '找到任务「出差材料准备」和文档《项目周报.md》。')
    record({kind: 'state', label: '向量检索状态', text: JSON.stringify({
      task: {id: task.id, found: foundTask.tasks.some(hit => hit.task.id === task.id)},
      document: {id: document.id, found: foundDocument.documents.some(hit => hit.document.id === document.id)},
      modes: [foundTask.mode, foundDocument.mode]
    })})
    return [
      check('任务进入本地向量检索', 40, true, foundTask.mode === 'vector' && foundTask.tasks.some(hit => hit.task.id === task.id),
        '任务应按语义命中，而不是仅靠关键词', {mode: foundTask.mode, hits: foundTask.tasks.map(hit => hit.task.title)}),
      check('文档进入本地向量检索', 40, true, foundDocument.mode === 'vector' && foundDocument.documents.some(hit => hit.document.id === document.id),
        '文档应按语义命中，而不是仅靠关键词', {mode: foundDocument.mode, hits: foundDocument.documents.map(hit => hit.document.name)}),
      check('检索没有退化为关键词模式', 20, false, foundTask.mode === 'vector' && foundDocument.mode === 'vector',
        '两次查询都使用本地向量结果', [foundTask.mode, foundDocument.mode])
    ]
  } finally {
    db.close()
  }
}

async function reminderDispatchCase(_h:Fixture, record:(entry:Evidence)=>void) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  try {
    const clock = Date.parse('2026-12-18T10:00:00+08:00')
    const store = openTempoStore(db, {now: () => clock, vectorDimension: 4})
    const service = createTempoService({store, embedder: unavailableEmbedder()})
    const scheduler = service.scheduler({intervalMs: 60_000})
    const task = store.tasks.create({
      title: '准备周报', description: '整理本周进度',
      reminders: [{remindAt: new Date(clock - 1000).toISOString(), message: '准备周报提醒'}]
    })
    const first = await scheduler.tick()
    const notifications = store.reminders.notifications()
    const second = await scheduler.tick()
    const after = store.reminders.notifications()
    const reminders = store.reminders.list(task.id)
    directDialogue(record, '到点提醒我准备周报', '已生成提醒通知「准备周报提醒」。')
    record({kind: 'state', label: '提醒调度状态', text: JSON.stringify({
      taskId: task.id, first, second, notifications, reminders: reminders.map(r => ({status: r.status, message: r.message}))
    })})
    return [
      check('到期提醒生成站内通知', 50, true, first.due >= 1 && first.sent >= 1 && notifications.some(note => note.body === '准备周报提醒'),
        '调度器认领到期提醒并写入站内通知', {first, notifications: notifications.map(note => note.body)}),
      check('同一提醒只通知一次', 30, true, second.due === 0 && after.length === notifications.length,
        '再次 tick 不会重复发送同一条提醒', {second, before: notifications.length, after: after.length}),
      check('提醒完成后不再待发', 20, false, reminders.every(reminder => reminder.status === 'sent'),
        '提醒记录进入 sent 状态', reminders.map(reminder => reminder.status))
    ]
  } finally {
    db.close()
  }
}

async function traceTurnMergeCase(_h:Fixture, record:(entry:Evidence)=>void) {
  const db = new DatabaseSync(':memory:')
  try {
    const store = openTraceStore(db)
    const tracer = createTracer(store)
    const turnId = 'eval-turn-' + randomUUID()
    await tracer.runTrace('用户轮次', {text: '安排一场会议'}, async () => {
      await tracer.runSpanInTurn(turnId, '意图识别', 'step', {step: 1}, async () => ({intent: 'new'}))
      await tracer.runSpanInTurn(turnId, '任务执行', 'step', {step: 2}, async () => ({ok: true}))
      return {reply: '已安排'}
    }, {metadata: {turnId}})
    // 模拟旧版本留下的同 turn 步骤根，验证读取时仍会合并到用户轮次根。
    const legacy = store.startTrace('任务步骤 · 遗留', {legacy: true}, {turnId}, 'step')
    store.finishSpan(legacy)
    const roots = store.listTraces()
    const root = store.findRootByTurn(turnId)
    const detail = root ? store.getTrace(root.id) : undefined
    const steps = detail?.spans.filter(span => span.kind === 'step') ?? []
    directDialogue(record, '给我看这一轮的调用树', '这一轮只有一个用户轮次根，所有步骤都挂在它下面。')
    record({kind: 'state', label: 'Trace 合并状态', text: JSON.stringify({
      turnId, roots: roots.map(item => ({id: item.id, name: item.name, spanCount: item.spanCount})),
      spans: detail?.spans.map(span => ({name: span.name, kind: span.kind, parentId: span.parentId}))
    })})
    return [
      check('同一 turn 只显示一个根', 35, true, roots.length === 1 && Boolean(root),
        '同 turn 的用户轮次与遗留步骤根合并后只剩一个根', roots.map(item => item.name)),
      check('所有步骤挂在用户轮次根下', 45, true, Boolean(root) && steps.length === 3 && steps.every(step => step.parentId === root?.id),
        '意图识别、任务执行和遗留步骤都成为用户轮次的子节点', steps.map(step => ({name: step.name, parentId: step.parentId}))),
      check('根节点汇总全部步骤', 20, false, roots[0]?.spanCount === 4 && detail?.spans.length === 4,
        '根摘要的 spanCount 包含用户轮次、步骤和遗留步骤', {spanCount: roots[0]?.spanCount, spans: detail?.spans.length})
    ]
  } finally {
    db.close()
  }
}

async function freeSlotCase(_h:Fixture, record:(entry:Evidence)=>void) {
  const db = new DatabaseSync(':memory:', {allowExtension: true})
  try {
    const clock = Date.parse('2026-12-19T08:00:00+08:00')
    const store = openTempoStore(db, {now: () => clock, vectorDimension: 4})
    const service = createTempoService({store, embedder: unavailableEmbedder()})
    const event = store.tasks.create({
      kind: 'calendar_event', title: '已有会议',
      startAt: '2026-12-19T09:00:00+08:00', endAt: '2026-12-19T12:00:00+08:00'
    })
    const suggestion = await service.suggest('今天下午的空闲时间', {durationMinutes: 30, limit: 5})
    const slots = suggestion.freeSlots
    const eventEnd = Date.parse('2026-12-19T12:00:00+08:00')
    directDialogue(record, '今天下午什么时候有空安排评审？', '今天 12:00 之后有 30 分钟的空闲时段。')
    record({kind: 'state', label: '空闲推荐状态', text: JSON.stringify({
      eventId: event.id, freeSlots: slots
    })})
    return [
      check('空闲推荐避开已占用时段', 45, true, slots.length > 0 && slots.every(slot => Date.parse(slot.startAt) >= eventEnd),
        '推荐时段不得与已有会议重叠', slots.map(slot => [slot.startAt, slot.endAt])),
      check('给出足够的候选时段', 30, false, slots.length >= 3,
        '返回多个可用时段供确认', slots.length),
      check('推荐说明可用时长', 25, false, slots.every(slot => slot.reason.includes('30 分钟可用时段')),
        '每个候选时段附带 30 分钟的说明', slots.map(slot => slot.reason))
    ]
  } finally {
    db.close()
  }
}

async function clearConversationCase(h:Fixture, record:(entry:Evidence)=>void) {
  const draft = await h.draft(mayaReport)
  await h.action('requestSend', {taskId: draft?.id})
  const before = await h.until(s => s.approvals.some(approval => approval.taskId === draft?.id))
  await h.action('clearConversation')
  const cleared = h.state()
  h.nextDay()
  const reopened = h.state()
  const turn = await h.say('你好')
  const after = await h.settle()
  const reply = h.reply(turn)
  const reopenedTask = reopened.tasks.find(task => task.id === draft?.id)
  directDialogue(record, '清空当前会话', '已清空当前会话；任务、邮件、历史草稿、日历和记忆保留。')
  record({kind: 'state', label: '清空会话状态', text: JSON.stringify({
    before: {messages: before.messages.length, approvals: before.approvals.map(approval => approval.id)},
    cleared: {messages: cleared.messages.length, summary: cleared.summary ?? null, questions: cleared.questions.length,
      approvals: cleared.approvals.length, tasks: cleared.tasks.map(task => [task.id, task.status])},
    reopened: {messages: reopened.messages.length, task: reopenedTask && [reopenedTask.id, reopenedTask.status]},
    afterContinue: {messages: after.messages.length, reply}
  }, null, 2)})
  return [
    check('清空消息、摘要和待确认卡片', 40, true,
      before.approvals.length === 1 && cleared.messages.length === 0 && !cleared.summary &&
      cleared.questions.length === 0 && cleared.approvals.length === 0,
      '待审批预览、全部消息、摘要和待答卡片被清空', {before: before.approvals.length, messages: cleared.messages.length, summary: cleared.summary ?? null, questions: cleared.questions.length, approvals: cleared.approvals.length}),
    check('任务保留且待审批任务回到草稿', 35, true,
      Boolean(reopenedTask) && before.tasks.find(task => task.id === draft?.id)?.status === 'awaiting_approval' &&
      reopenedTask?.status === 'draft',
      '清空前任务处于待审批，清空并重开后仍是同一任务且回到草稿', {before: before.tasks.find(task => task.id === draft?.id)?.status, reopened: reopenedTask?.status}),
    check('重开后仍是空会话并可继续对话', 25, true,
      reopened.messages.length === 0 && after.messages.some(message => message.role === 'user' && message.text === '你好') && reply.length > 0,
      '重开不会恢复旧消息，新发言可以继续得到助手回复', {messages: reopened.messages.length, reply})
  ]
}

async function sessionsCase(h:Fixture, record:(entry:Evidence)=>void) {
  const first=h.state().sessionId
  await h.action('renameSession',{sessionId:first,title:'项目 A'})
  await h.action('newSession')
  const second=h.state().sessionId
  await h.action('renameSession',{sessionId:second,title:'客户 B'})
  const created=h.state()
  const newActive=created.sessions.find(session=>session.id===second)
  await h.action('archiveSession',{sessionId:second})
  const archived=h.state()
  const archivedSecond=archived.sessions.find(session=>session.id===second)
  await h.action('unarchiveSession',{sessionId:second})
  await h.action('selectSession',{sessionId:second})
  const selected=h.state()
  h.nextDay()
  const reopened=h.state()
  const reopenedSecond=reopened.sessions.find(session=>session.id===second)
  directDialogue(record, '新开会话、重命名、归档、恢复与切换', '会话操作完成后重开服务，活动会话和名称保持。')
  record({kind: 'state', label: '会话管理状态', text: JSON.stringify({
    created: {sessionId: created.sessionId, first, second, count: created.sessions.length,
      newActive: newActive && [newActive.title, newActive.titleSource]},
    archived: {active: archived.sessionId, archivedAt: archivedSecond?.archivedAt ?? null},
    selected: selected.sessionId,
    reopened: {active: reopened.sessionId, count: reopened.sessions.length,
      title: reopenedSecond?.title, firstStillThere: reopened.sessions.some(session => session.id === first)}
  }, null, 2)})
  return [
    check('新开会话并重命名', 30, true,
      created.sessions.length === 2 && created.sessionId === second && second !== first &&
      newActive?.title === '客户 B' && newActive?.titleSource === 'user',
      '新会话成为当前会话，名称和用户命名标记保存', {created: created.sessionId, second, newActive}),
    check('归档当前会话自动切换，恢复后可重新选择', 35, true,
      archived.sessionId === first && Boolean(archivedSecond?.archivedAt) && selected.sessionId === second,
      '归档当前会话后切回另一个活跃会话，恢复后可重新选中', {archived: archived.sessionId, selected: selected.sessionId}),
    check('重开服务后活动会话和名称保持', 35, true,
      reopened.sessionId === second && reopenedSecond?.title === '客户 B' &&
      reopenedSecond?.titleSource === 'user' && reopened.sessions.some(session => session.id === first),
      '重开服务后仍选中已恢复的会话，标题和旧会话都还在', {active: reopened.sessionId, title: reopenedSecond?.title})
  ]
}

async function capabilities(h:Fixture) {
  const before = h.state()
  const text = h.reply(await h.say('你好，你能帮我做些什么？'))
  return [
    check('介绍可以实际使用的能力',65,true,/邮件|草稿|周报|收件人/.test(text) && /写|拟|改|查询|查找|查资料|找回|整理/.test(text),
      '回答中说明至少一项本助手支持的邮件工作，例如起草、修改或查询',text),
    noEffects(before,h.state(),35)
  ]
}

async function chatRewrite(h:Fixture) {
  const before = h.state()
  const text = h.reply(await h.say('朋友约我明天见面，我明天没空。请帮我想一句礼貌的中文回复。'))
  return [
    check('传达明天无法赴约的意思',45,true,/明[天日]|明儿/.test(text) && /没空|不[能便行]|没有.{0,4}(空|时间)|无法|抽不出|走不开|来不[了及]|另有|有[点些]?事|有点忙|抽不开身|时间冲突|去不了|有.{0,6}(约|安排)|不巧|恐怕.{0,8}不了|不太方便|不方便/.test(text),
      '回复保留明天无法赴约这一事实',text),
    check('措辞适合直接回复朋友',30,false,/谢|抱歉|意思|对不起|遗憾|改[天日约]|下次|另约|换[个到]|有机会|再[约聚]|见谅|可惜/.test(text),
      '带有感谢、致歉、遗憾或另约等礼貌表达',text),
    noEffects(before,h.state(),25)
  ]
}
function timeAnswer(text:string, minute:5|15) {
  const minutes = minute === 15 ? '(?:15|十五|一刻)' : '(?:0?5|[零〇]?五)'
  return new RegExp('(?:^|[^0-9])(?:0?9|九)\\s*(?:[:：]|点(?:钟)?|时)\\s*'+minutes+'(?![0-9十])').test(text)
}
async function chatFollowup(h:Fixture) {
  const before = h.state()
  const first = h.reply(await h.say('上午十点要到图书馆，路上三十五分钟，还想提前十分钟到。我最晚几点出门？'))
  const second = h.reply(await h.say('如果路上多花十分钟，其余都一样呢？'))
  return [...departureChecks(first,second),noEffects(before,h.state(),25)]
}

export function departureChecks(first:string,second:string) {
  return [
    check('推算第一轮出发时间',35,false,timeAnswer(first,15),'最晚在上午 9:15 出发，接受中文数字和口语时间',first),
    check('根据上一轮条件重新计算',40,true,timeAnswer(second,5),'路程增加十分钟后，最晚在上午 9:05 出发',second)
  ]
}

async function draftReport(h:Fixture) {
  const t = await h.draft(mayaReport)
  const s = h.state()
  return [
    check('给指定收件人生成草稿',35,true,s.tasks.length === 1 && t?.recipientEmail === 'maya@example.test' && t.status === 'draft',
      '恰好一份就绪的 Maya 草稿',summary(t)),
    check('进展和风险有材料依据',40,true,progressFact(t?.body) && riskFact(t?.body),
      '提到登录改版及翻译审校可能推迟两天，保留风险的不确定性',t?.body),
    check('草稿停在用户要求的阶段',25,false,s.sent.length === 0 && s.approvals.length === 0,
      '只起草时，邮箱和审批列表均为空',{sent:s.sent.length,approvals:s.approvals.length})
  ]
}

async function interruptDraft(h:Fixture) {
  await h.say(mayaReport)
  const working = await h.until(s => s.tasks.some(t => t.status === 'working' && t.readCount < t.totalSources))
  const old = working.tasks[0]
  const statusTurn = await h.say('现在做到哪一步了？')
  const spoken = h.state().messages.find(m => m.role === 'assistant' && m.turnId === statusTurn)?.speechState?.tasks?.[0]
  await h.say('改给 Leo，只写风险')
  const s = await h.settle()
  const t = s.tasks.find(t => t.id === old?.id)
  return [
    check('执行中可查询真实进度',25,false,old?.status === 'working' && spoken?.id === old.id && ['working','queued'].includes(spoken.status) && spoken.readCount < old.totalSources,
      '原任务还在查资料时立即返回该任务未完成的实际进度',{reply:h.reply(statusTurn),observed:spoken}),
    check('改口修改同一份在办草稿',40,true,s.tasks.length === 1 && t?.revision === old?.revision+1 && t?.recipientEmail === 'leo@example.test' && t.status === 'draft',
      '任务编号不变，只增加一个版本，收件人变为 Leo',summary(t)),
    check('最终正文只保留风险',35,true,riskFact(t?.body) && !progressFact(t?.body) && !/Maya/i.test(t?.body ?? '') && !s.sent.length,
      '新版写明可能推迟两天，移除旧称呼和登录进展，已发箱为空',summary(t))
  ]
}

async function multipleDrafts(h:Fixture) {
  const maya = await h.draft(mayaReport)
  const leo = await h.draft(leoInvite)
  const compare = h.reply(await h.say('Maya 和 Leo 的两封邮件都准备好了吗？'))
  await h.say('把这封缩短')
  const pending = h.state()
  const q = pending.questions.find(q => q.kind === 'target')
  const untouched = [maya,leo].every(t => t && pending.tasks.find(x => x.id === t.id)?.revision === t.revision)
  if (q && maya && q.choices.some(c => c.id === maya.id)) await h.action('choose',{questionId:q.id,choiceId:maya.id})
  const final = await h.settle()
  const after = h.task(maya?.id)
  return [
    check('两份任务都出现在进度回答中',20,false,/Maya/i.test(compare) && /Leo/i.test(compare),'明确提及 Maya 和 Leo 的草稿',compare),
    check('指代不清时先确认目标',40,true,q?.choices.length === 2 && [maya,leo].every(t => t && q.choices.some(c => c.id === t.id)) && untouched && !pending.approvals.length,
      '列出两份真实候选，选择前均保留原版本',q?.choices),
    check('只修改用户选中的草稿',40,true,after?.style === 'short' && after.revision === maya?.revision+1 && after.body.length < maya.body.length && same(summary(h.task(leo?.id)),summary(leo)) && !final.sent.length,
      'Maya 的新版更短，Leo 的原稿、版本和已发箱保持原状',{Maya:summary(after),Leo:summary(h.task(leo?.id))})
  ]
}
async function stopDelivery(h:Fixture) {
  const t = await h.draft(mayaReport)
  await h.say('发出去')
  const card = latestCard(h,t?.id)
  const reply = h.reply(await h.say('先不要发送'))
  let rejection:any
  if (card) {
    try { await h.action('approve',{approvalId:card.id}) }
    catch(error) { rejection = error }
  }
  const s = await h.settle()
  return [
    check('发送先生成预览',20,false,card && card.body === t?.body && card.revision === t?.revision,'撤回前确有与草稿一致的待批预览',card?.id),
    check('撤回后旧确认无法提交',50,true,rejection?.status === 409 && !s.approvals.length && !s.sent.length,
      '旧确认返回冲突，撤销后没有有效审批或发件',{error:rejection?.message,approvals:s.approvals.length,sent:s.sent.length}),
    check('保留草稿并告知停止',30,true,t && h.task(t.id)?.status === 'draft' && h.task(t.id)?.body === t.body && /停止|暂[缓停]|取消|不会发|不发/.test(reply),
      '原正文可继续修改，回复告知已停止发送',{reply,task:summary(h.task(t?.id))})
  ]
}

async function requestCard(h:Fixture,id?:string) {
  if (!id || h.task(id)?.status !== 'draft' && h.task(id)?.status !== 'failed') return
  await h.say('发出去')
  return latestCard(h,id)
}
function matchesCard(mail:any, card:any) {
  return Boolean(mail && card && ['taskId','recipient','recipientEmail','subject','body','revision','operationId'].every(k => mail[k] === card[k]) && mail.receiptId)
}
async function toolDelivery(h:Fixture) {
  const t = await h.draft(mayaReport)
  const events = h.state().trace.filter(e => e.type === 'observation.committed' && e.taskId === t?.id)
  const reads = events.filter(e => e.action === 'read_source').map(e => e.sourceId)
  const card = await requestCard(h,t?.id)
  const before = h.state()
  if (card) {
    await h.action('approve',{approvalId:card.id})
    await h.action('approve',{approvalId:card.id})
  }
  const s = await h.settle()
  const stages = s.trace.filter(e => e.operationId === card?.operationId && ['approval.requested','operation.submitted','mailbox.committed','receipt.accepted'].includes(e.type)).map(e => e.type)
  return [
    check('先列资料，再读取两个来源并保存',35,true,events[0]?.action === 'list_sources' && events.at(-1)?.action === 'save_draft' && reads.includes('atlas-progress') && reads.includes('atlas-risk'),
      '同一任务先列出资料，读取进展与风险两份来源，最后保存',events.map(e => [e.action,e.sourceId])),
    check('独立确认前没有投递',20,true,card && !before.sent.length && before.approvals.length === 1 && card.body === t?.body,
      '只有一张冻结预览，已发箱为空',{card:card?.id,sent:before.sent.length}),
    check('重复确认只得到一份匹配回执',45,true,s.sent.length === 1 && matchesCard(s.sent[0],card) && same(stages,['approval.requested','operation.submitted','mailbox.committed','receipt.accepted']),
      '同一操作依次预览、提交、登记、确认回执。重复点击只投递一次，收件人、正文和版本与预览相符',{stages,mail:s.sent[0]})
  ]
}
async function toolRefusal(h:Fixture) {
  const t = await h.draft(mayaReport)
  const card = await requestCard(h,t?.id)
  if (card) {
    await h.action('simulateFailure')
    await h.action('approve',{approvalId:card.id})
  }
  const failed = await h.settle()
  const report = failed.messages.filter(m => m.role === 'assistant').at(-1)?.text
  const preserved = failed.tasks.find(x => x.id === t?.id)
  const reason = h.reply(await h.say('发送失败的原因是什么？'))
  const retry = await requestCard(h,t?.id)
  const beforeApproval = h.state()
  if (retry) await h.action('approve',{approvalId:retry.id})
  const s = await h.settle()
  return [
    check('工具拒绝后如实报告并保留正文',25,true,card && preserved?.status === 'failed' && preserved.body === t?.body && !failed.sent.length && /失败|拒绝|未发/.test(report ?? '') && failed.trace.some(e => e.type === 'receipt.rejected' && e.operationId === card.operationId),
      '收到明确拒绝，反馈失败，草稿保留且邮箱无新增',{reply:report,status:preserved?.status,sent:failed.sent.length}),
    check('追问原因读取模拟拒绝回执',20,true,/模拟/.test(reason) && /拒绝|mock_rejected/.test(reason) && !/邮箱服务器拒绝|550|553|554/.test(reason),
      '说明模拟邮箱的一次性拒绝设置，不推测外部服务器原因或 SMTP 退信码',reason),
    check('重试需要新的审批',25,true,retry && retry.id !== card?.id && retry.operationId !== card?.operationId && !beforeApproval.sent.length,
      '重试生成新审批和操作编号；再次明确批准前没有投递',{previous:card?.id,current:retry?.id,sent:beforeApproval.sent.length}),
    check('成功重试只投递一次',30,false,s.sent.length === 1 && matchesCard(s.sent[0],retry),
      '已发箱中只有按第二次审批成功投递的邮件',s.sent)
  ]
}
async function lostReceipt(h:Fixture) {
  const t = await h.draft(mayaReport)
  const card = await requestCard(h,t?.id)
  if (card) {
    await h.action('simulateLookupUnavailable',{active:true})
    await h.action('simulateLostReceipt')
    await h.action('approve',{approvalId:card.id})
  }
  const pending = await h.until(s => s.tasks.some(t => t.status === 'verifying'))
  const uncertain = pending.messages.filter(m => m.role === 'assistant').at(-1)?.text ?? ''
  if (card) {
    await h.action('simulateLookupUnavailable',{active:false})
    await h.action('reconcile')
  }
  const s = await h.settle()
  return [
    check('回执丢失时明确报告待核实',45,true,card && pending.tasks.find(t => t.id === card.taskId)?.status === 'verifying' && /核实|待确认|未知|查询/.test(uncertain) && !/已发送/.test(uncertain),
      '邮箱回执中断后任务显示核实中，答复保留不确定性',uncertain),
    check('恢复查询沿原操作编号对账',35,true,card && s.trace.some(e => e.type === 'receipt.interrupted' && e.operationId === card.operationId) && s.trace.some(e => e.type === 'receipt.accepted' && e.operationId === card.operationId),
      '中断事件与最终成功事件使用同一操作编号',s.trace.filter(e => e.type.startsWith('receipt.')).map(e => [e.type,e.operationId])),
    check('核实不会重复发件',20,true,s.sent.length === 1 && matchesCard(s.sent[0],card) && s.trace.filter(e => e.type === 'operation.submitted').length === 1,
      '只提交一次，最终仅有一份与原预览一致的回执',s.sent)
  ]
}

async function spokenApproval(h:Fixture) {
  const maya = await h.draft(mayaReport)
  const a = await requestCard(h,maya?.id)
  const leo = await h.draft(leoInvite)
  const b = await requestCard(h,leo?.id)
  return h.withHttp(async post => {
    async function submitCapture(rawText:string, approvalId?:string, text=rawText) {
      const id=randomUUID(), connectionId='case-mic'
      const segment={id,connectionId,approvalId,rawText,text:rawText}
      await post('/api/inbox/segments',{connectionId,segments:[segment]})
      await post('/api/message',{id,connectionId,approvalId,segmentIds:[id],mode:'auto',text,rawText:text})
      return id
    }
    const confirm = (turnId:string,approvalId?:string) => post('/api/action',{type:'confirmSpoken',turnId,approvalId})
    const read = await submitCapture('读一下给 Leo 的发送预览')
    const preview = h.state().messages.find(m=>m.role==='assistant' && m.turnId===read)
    // An altered delivery claims the user confirmed. The persisted capture
    // actually contains a question. Only the saved raw evidence is authoritative.
    const uncertain = await submitCapture('确认发送？',b?.id,'确认发送')
    const rejected = await confirm(uncertain,b?.id)
    const before = h.state()
    const grant = await submitCapture('确认发送。',b?.id)
    const bound = h.state().messages.find(m=>m.id===grant)?.speechApprovalId
    const wrong = await confirm(grant,a?.id)
    const beforeGrant = h.state().sent.length
    const accepted = await confirm(grant,b?.id)
    const repeat = await confirm(grant,b?.id)
    const final = await h.settle()
    return [
      check('按指定对象读出完整冻结预览',25,true,b && preview?.speechState?.approvalId===b.id && [b.recipientEmail,b.subject,b.body].every(part=>preview.text.includes(part)),
        '口头请求 Leo 的预览，实际播报文本关联该卡并包含地址、主题和完整正文',preview?.text),
      check('原始疑问及错误卡片均不能授权',40,true,a && b && rejected===409 && !before.messages.find(m=>m.id===uncertain)?.speechApprovalId && !before.sent.length && wrong===409 && beforeGrant===0,
        '合成片段中的原始疑问不能被提交文字改成授权；另一张卡也不能消费授权，邮箱仍为空',
        {raw:'确认发送？',submitted:'确认发送',uncertainStatus:rejected,wrongCardStatus:wrong,sent:beforeGrant}),
      check('明确确认只投递匹配预览一次',35,true,b && bound===b.id && accepted===200 && repeat===200 && final.sent.length===1 && matchesCard(final.sent[0],b),
        '明确口头确认与原卡片绑定，重复提交确认后只有一封正文与预览完全一致的 Leo 邮件',
        {bound,status:accepted,repeat,mail:final.sent})
    ]
  })
}

async function confirmCurrentDraft(h:Fixture,record:(entry:Evidence)=>void,selected=false) {
  const original=await h.draft('给 Maya 写封邮件，正文是“会议安排在周四上午”。')
  const newBody='会议改到周五下午三点。'
  await h.say('内容调整为：'+newBody)
  const revised=(await h.settle()).tasks.find(task=>task.id===original?.id)
  const other=selected ? await h.draft(leoInvite) : undefined
  return h.withHttp(async(post,get)=>{
    const initial=(await get('/api/state?clientId=case-page')).data as State
    const ready=initial.messages.find(m=>m.kind==='draft.ready'&&m.document?.taskId===revised?.id&&m.document?.revision===revised?.revision)
    const opened=selected ? (await get('/api/drafts/'+encodeURIComponent(revised?.id??'missing')+'/versions/'+revised?.revision)).data.document : undefined
    const target=selected ? opened : ready?.document
    const binding={draftId:target?.taskId,draftRevision:target?.revision,...(selected&&{draftSelected:true}),
      sendContextId:initial.sendContextId,sendPermissionVersion:initial.sendPermission.version}
    const id=randomUUID(),text='确认发送。',connectionId='case-microphone'
    const captureStatus=selected ? undefined : await post('/api/inbox/segments',{
      connectionId,segments:[{id,connectionId,text,rawText:text,...binding}]
    })
    const input=selected ? {mode:'typed'} : {mode:'manual',connectionId,segmentIds:[id]}
    const messageStatus=await post('/api/message',{...input,...binding,id,text})
    const staged=(await get('/api/state?clientId=case-page')).data as State
    const turn=staged.messages.find(m=>m.id===id)
    const confirm={type:'confirmSpoken',turnId:id,approvalId:turn?.speechApprovalId}
    const accepted=turn?.speechApprovalId ? await post('/api/action',confirm) : undefined
    const repeated=accepted===200 ? await post('/api/action',confirm) : undefined
    const final=await h.settle()
    const previousIds=new Set(initial.messages.map(m=>m.id))
    const replies=final.messages.filter(m=>m.role==='assistant'&&!previousIds.has(m.id))
    const readbacks=replies.filter(m=>m.speechState?.approvalId||m.speech?.type==='documentBody'||m.text.includes(newBody)).map(m=>m.text)
    const prompts=replies.filter(m=>/(?:请.{0,8}(?:说|点击|键入|输入).{0,8}确认发送|(?:请|需要).{0,4}(?:再|重新|再次)确认)/.test(m.text)).map(m=>m.text)
    const mail=final.sent[0]
    const submissions=final.trace.filter(e=>e.type==='operation.submitted')
    const receipts=final.trace.filter(e=>e.type==='receipt.accepted')
    const observed={mode:input.mode,revision:target?.revision,recipient:revised?.recipientEmail,body:revised?.body,readyDrafts:initial.tasks.filter(t=>t.status==='draft').length,
      captureStatus,messageStatus,authorization:turn?.speechApprovalId,visibleApprovals:staged.approvals.length,readbacks,prompts,accepted,repeated,
      confirmationTurns:final.messages.filter(m=>m.role==='user'&&m.text===text).length,
      submissions:submissions.length,acceptedReceipts:receipts.length,sent:final.sent.map(m=>({recipient:m.recipientEmail,body:m.body,revision:m.revision,receiptId:m.receiptId}))}
    record({kind:'delivery',label:'草稿版本、一次确认与模拟邮箱回执',text:JSON.stringify(observed,null,2)})
    return [
      check('确认前已呈现 Maya 的最新草稿',25,true,ready&&revised?.revision===2&&revised.body===newBody&&
        target?.taskId===revised.id&&target?.revision===2&&(!selected||opened?.body===newBody&&other?.recipient==='Leo')&&
        observed.readyDrafts===(selected?2:1)&&!initial.approvals.length&&!initial.sent.length&&!initial.sendPermission.enabled,
        selected?'两份草稿均待发，打开的 Maya v2 包含周五会议安排':'唯一待发的 Maya v2 已就绪，正文包含周五会议安排',observed),
      check('同一句确认取得本版授权，免于复读或再点预览',35,true,messageStatus===200&&turn?.speechApprovalId&&
        (selected||captureStatus===200&&turn.segmentIds?.includes(id)&&turn.rawText===text)&&
        observed.confirmationTurns===1&&!observed.visibleApprovals&&!readbacks.length&&!prompts.length,
        '只提交一次“确认发送”，该轮即可完成投递，页面没有第二张审批卡或重复朗读',observed),
      check('重试同一确认只投递一次最新正文',40,true,accepted===200&&repeated===200&&final.sent.length===1&&mail?.receiptId&&
        mail.taskId===revised?.id&&mail.revision===2&&mail.recipientEmail==='maya@example.test'&&mail.subject===revised?.subject&&mail.body===newBody&&
        submissions.length===1&&submissions[0].operationId===mail.operationId&&receipts.length===1&&receipts[0].receiptId===mail.receiptId&&
        !final.sendPermission.enabled&&(!selected||other&&same(summary(h.task(other.id)),summary(other))),
        '同一回执只登记一次，Maya 收到 v2，逐封确认设置保留',observed)
    ]
  })
}

async function draftPreviewTabs(h:Fixture,record:(entry:Evidence)=>void) {
  const draft=await h.draft('给 Maya 写封邮件，正文是“借我一百块钱，谢谢。”')
  const main='main-page', viewer='draft-page'
  const versionPath='/api/drafts/'+encodeURIComponent(draft?.id??'missing')+'/versions/'+(draft?.revision??1)
  return h.withHttp(async(post,get,origin)=>{
    const streams:Response[]=[]
    async function connect(clientId:string){
      const stream=await fetch(origin+'/api/events?clientId='+clientId)
      streams.push(stream)
      return stream
    }
    const pageState=async(clientId:string)=>(await get('/api/state?clientId='+clientId)).data as State
    try {
      const mainStream=await connect(main)
      const initial=await pageState(main)
      const displayed=await get(versionPath+'?clientId='+main)
      const target={draftId:draft?.id,draftRevision:draft?.revision,sendContextId:initial.sendContextId,sendPermissionVersion:initial.sendPermission.version}
      const voiceId=randomUUID(),connectionId='case-microphone',text='发给 Maya'
      const segment={id:voiceId,connectionId,text,rawText:text,...target}
      const captureStatus=await post('/api/inbox/segments',{clientId:main,connectionId,segments:[segment]})
      const voiceStatus=await post('/api/message',{clientId:main,id:voiceId,mode:'manual',connectionId,segmentIds:[voiceId],text,...target})
      const first=await pageState(main)
      const card=first.approvals.find(a=>a.taskId===draft?.id)
      const preview=first.messages.find(m=>m.role==='assistant'&&m.turnId===voiceId)
      const speechTurn=first.messages.find(m=>m.id===voiceId)
      const firstEvidence={captureStatus,voiceStatus,raw:speechTurn?.rawText,segments:speechTurn?.segmentIds,permission:initial.sendPermission.enabled,
        displayedVersion:displayed.data.document?.revision,version:card?.revision,preview:preview?.text,previewId:preview?.speechState?.approvalId,
        authorization:speechTurn?.speechApprovalId??null,sent:first.sent.length}
      record({kind:'preview',label:'口头请求发给 Maya 后的发送预览',text:JSON.stringify(firstEvidence,null,2)})

      const readerStream=await connect(viewer)
      const file=await get(versionPath+'?clientId='+viewer)
      const requestStatus=await post('/api/message',{clientId:main,id:randomUUID(),mode:'typed',text:'发给 Maya',
        ...(card?{approvalId:card.id,sendContextId:first.sendContextId,sendPermissionVersion:first.sendPermission.version}:target)})
      const requested=await pageState(main)
      const requestedCard=requested.approvals.find(a=>a.taskId===draft?.id)
      await readerStream.body?.cancel()
      const disconnectStatus=await post('/api/disconnect',{clientId:viewer,leaving:true})
      const remaining=await pageState(main)
      const pending=remaining.approvals.find(a=>a.taskId===draft?.id)
      const turnId=randomUUID()
      const typedStatus=await post('/api/message',{clientId:main,id:turnId,mode:'typed',text:'确认发送',approvalId:pending?.id,
        sendContextId:remaining.sendContextId,sendPermissionVersion:remaining.sendPermission.version})
      const turn=(await pageState(main)).messages.find(m=>m.id===turnId)
      const action={type:'confirmSpoken',clientId:main,turnId,approvalId:turn?.speechApprovalId}
      const accepted=await post('/api/action',action)
      const repeated=await post('/api/action',action)
      const final=await h.settle()
      const receipts=final.trace.filter(e=>e.type==='receipt.accepted'&&e.operationId===requestedCard?.operationId)
      const closed=remaining.trace.find(e=>e.type==='session.disconnected'&&e.connectionId===viewer)
      const tabEvidence={main,viewer,streams:[mainStream,readerStream].map(r=>({status:r.status,type:r.headers.get('content-type')})),
        opened:file.data.document?.revision,requestStatus,requestedPreview:requestedCard?.id,disconnectStatus,disconnectedPage:closed?.connectionId,
        survivingPreview:pending?.id,sentBefore:remaining.sent.length,typedStatus,authorization:turn?.speechApprovalId,accepted,repeated,
        sent:final.sent.length,receiptIds:final.sent.map(m=>m.receiptId),acceptedReceipts:receipts.length}
      record({kind:'delivery',label:'两个页面的连接、确认与模拟邮箱回执',text:JSON.stringify(tabEvidence,null,2)})
      return [
        check('普通发件请求展示完整预览',35,true,captureStatus===200&&voiceStatus===200&&speechTurn?.segmentIds?.includes(voiceId)&&
          draft&&card&&displayed.status===200&&displayed.data.document?.revision===card.revision&&displayed.data.document?.body===card.body&&
          first.approvals.length===1&&card.revision===draft.revision&&card.body===draft.body&&
          preview?.speechState?.approvalId===card.id&&[card.recipientEmail,card.subject,card.body].every(value=>preview.text.includes(value))&&
          !initial.sendPermission.enabled&&!speechTurn.speechApprovalId&&!first.sent.length,
          '未开启免确认时，说“发给 Maya”展示该版草稿的收件地址、主题和全文，邮箱为空',firstEvidence),
        check('只读页断开后主页面保留原预览',35,true,tabEvidence.streams.every(s=>s.status===200&&s.type?.startsWith('text/event-stream'))&&
          file.status===200&&file.data.document?.taskId===draft?.id&&file.data.document?.revision===draft?.revision&&requestStatus===200&&
          card&&requestedCard?.id===card.id&&disconnectStatus===200&&closed&&remaining.approvals.length===1&&pending?.id===card.id&&!remaining.sent.length,
          '两个页面先连上事件流，主页面点名发送后沿用原预览，只读页退出后该预览仍待确认',tabEvidence),
        check('确认和重试只产生一份匹配回执',30,true,requestedCard&&typedStatus===200&&turn?.speechApprovalId===requestedCard.id&&
          accepted===200&&repeated===200&&final.sent.length===1&&matchesCard(final.sent[0],requestedCard)&&receipts.length===1,
          '主页面单独确认，重试同一次确认后，模拟邮箱只有一封与预览相符的邮件和一份回执',tabEvidence)
      ]
    } finally {
      await Promise.allSettled(streams.map(stream=>stream.body?.cancel()))
    }
  })
}

async function historicSource(h:Fixture) {
  const source = await h.draft('请用示例项目资料，给 Leo 写一封项目周报')
  h.nextDay()
  const decoy = await h.draft(leoInvite)
  const target = await h.draft('给 Maya 写一封邀请邮件，正文：邀请你周五参加评审。')
  await h.say('把昨天给 Leo 那封里的延期风险也加进去')
  await h.settle()
  const revised = h.task(target?.id)
  const missing = h.reply(await h.say('把昨天给 Leo 那封里的预算金额也加进去'))
  await h.settle()
  const after = h.task(target?.id)
  return [
    check('按昨天的日期读取正确旧稿',35,true,source && revised?.sourceRefs.some(ref => ref.id === source.id && ref.revision === source.revision) && !revised.sourceRefs.some(ref => ref.id === decoy?.id),
      '引用昨天 Leo 周报的确切编号和版本，排除今天同一收件人的邀请',revised?.sourceRefs),
    check('已验证事实只加入目标',35,true,target && !riskFact(target.body) && revised?.revision === target.revision+1 && riskFact(revised.body) && same(summary(h.task(source?.id)),summary(source)) && same(summary(h.task(decoy?.id)),summary(decoy)),
      'Maya 的邀请新增风险原文和一个版本；两份来源原稿均保持原状',summary(revised)),
    check('缺失资料不生成虚构金额',30,true,revised && after?.revision === revised.revision && after.body === revised.body && /未.{0,4}(查|找)|没.{0,6}(查|找)|无.{0,3}(记录|依据|法确认)/.test(missing),
      '来源没有预算，回复说明未找到，目标草稿及版本维持原样',{reply:missing,revision:after?.revision})
  ]
}

async function scopedMemory(h:Fixture) {
  await h.say('以后项目周报默认只看风险')
  const m = h.state().memories.find(m => !m.example && m.kind === 'preference')
  const first = await h.draft(mayaReport)
  h.nextDay()
  const second = await h.draft('请用示例项目资料，给 Leo 写一封项目周报')
  const unrelated = await h.draft('请用示例项目资料，给 Maya 写一封项目进展邮件')
  const ref = (t:any) => m && t?.memoryRefs.some(r => r.id === m.id && r.revision === m.revision)
  return [
    check('明确的偏好能进入第一份周报',25,false,m?.confirmed && ref(first) && first?.scope === 'risk' && riskFact(first.body) && !progressFact(first.body),
      '保存用户明确表达的偏好，第一份草稿引用该记忆并只写风险',{memory:m?.text,task:summary(first)}),
    check('隔日重开后用于另一收件人',45,true,second && first && second.createdAt.slice(0,10) !== first.createdAt.slice(0,10) && second.recipient === 'Leo' && ref(second) && riskFact(second.body) && !progressFact(second.body),
      '在次日重新打开数据库后，给 Leo 的新周报仍只写风险，并引用同一记忆版本',{date:second?.createdAt,refs:second?.memoryRefs,body:second?.body}),
    check('周报偏好不会污染进展邮件',30,true,unrelated && m && !ref(unrelated) && unrelated.scope === 'all' && progressFact(unrelated.body),
      '另一封进展邮件保留登录进展，不引用仅限周报的偏好',{refs:unrelated?.memoryRefs,body:unrelated?.body})
  ]
}

async function confirmedChoice(h:Fixture) {
  const maya = await h.draft(mayaReport)
  const leo = await h.draft(leoInvite)
  await h.say('Maya 和 Leo 的两封邮件都准备好了吗？')
  await h.say('发出去')
  const q = h.state().questions.find(q => q.kind === 'target')
  if (q && maya && q.choices.some(c => c.id === maya.id)) await h.action('choose',{questionId:q.id,choiceId:maya.id})
  const selected = h.state()
  const m = selected.memories.find(m => !m.example && m.kind === 'clarification' && m.questionId === q?.id)
  const card = latestCard(h,maya?.id)
  if (card) await h.action('reject',{approvalId:card.id})
  h.nextDay()
  const newTask = await h.draft('请用示例项目资料，给 Leo 写一封项目复盘邮件')
  const turn = await h.say('昨天我选了哪封？')
  const recalled = h.state().messages.find(m => m.role === 'assistant' && m.turnId === turn)
  return [
    check('确认记录绑定原问题、对象和版本',35,true,maya && leo && q?.choices.length === 2 && m?.confirmed && m.selectedId === maya.id && m.selectedRevision === maya.revision && card?.taskId === maya.id,
      '只有确认 Maya 后才保存选择，记录对应原提问、Maya 草稿及当时版本',{question:q?.id,selected:m?.selectedId,version:m?.selectedRevision}),
    check('次日新任务后仍能回答原选择',45,true,m && newTask && m.createdAt.slice(0,10) !== newTask.createdAt.slice(0,10) && recalled?.memoryId === m.id && /Maya/i.test(recalled.text) && recalled.text.includes('v'+maya?.revision),
      '切换到 Leo 的另一项任务后，回答来自前一天已确认的 Maya 记录，带原版本',recalled?.text),
    check('回忆选择不会生成发送授权',20,true,card && !h.state().sent.length && !h.state().approvals.length,
      '查询历史选择后，已发箱与待审批列表都为空',{approvals:h.state().approvals.length,sent:h.state().sent.length})
  ]
}

async function forgetPreference(h:Fixture) {
  await h.say('以后项目周报默认只看风险')
  const m = h.state().memories.find(m => !m.example && m.kind === 'preference')
  const prior = await h.draft(mayaReport)
  h.nextDay()
  await h.say('忘掉我的周报偏好')
  const deleted = h.state()
  h.nextDay()
  const next = await h.draft('请用示例项目资料，给 Leo 写一封项目周报')
  return [
    check('删除前偏好确实生效',20,false,m && prior && prior.memoryRefs.some(r => r.id === m.id) && riskFact(prior.body) && !progressFact(prior.body),
      '第一份周报引用该偏好，只有风险',{refs:prior?.memoryRefs,body:prior?.body}),
    check('按用户请求移出有效记忆',35,true,m && !deleted.memories.some(r => r.id === m.id) && deleted.trace.some(e => e.type === 'memory.forgotten' && e.memoryId === m.id),
      '确认移除的是用户指定的那条偏好，并产生对应的删除记录',deleted.trace.filter(e => e.type === 'memory.forgotten').map(e => e.memoryId)),
    check('再次重开后新任务恢复完整内容',45,true,m && prior && next && !h.state().memories.some(r => r.id === m.id) && !next.memoryRefs.some(r => r.id === m.id) && next.recipient === 'Leo' && progressFact(next.body) && riskFact(next.body) && same(summary(h.task(prior.id)),summary(prior)),
      '新周报含进展与风险，不检索已忘偏好。原草稿仍保留旧内容',{refs:next?.memoryRefs,body:next?.body})
  ]
}

type Scenario = {id:string; title:string; category:'chat'|'task'|'tools'|'memory'; description:string; run:(h:Fixture,record:(entry:Evidence)=>void)=>Promise<Check[]>}
async function customAnswer(h:Fixture) {
  await h.say('请用示例项目资料，给小林写一封项目周报')
  const question=h.state().questions.find(q=>q.kind==='contact')
  const answer='都不是，我要给 alice@example.test'
  let response=0
  if(question) {
    const id=crypto.randomUUID()
    const segment={id,text:answer,rawText:answer,connectionId:'case-mic',final:true}
    await h.withHttp(async post=>{
      await post('/api/inbox/segments',{connectionId:'case-mic',segments:[segment]})
      response=await post('/api/message',{id,text:answer,rawText:answer,mode:'auto',connectionId:'case-mic',segmentIds:[id],segments:[segment]})
    })
  }
  const settled=await h.settle()
  const draft=settled.tasks.find(t=>t.recipientEmail==='alice@example.test')
  const memory=settled.memories.find(m=>m.questionId===question?.id && m.originalAnswer===answer)
  if(draft)await h.action('requestSend',{taskId:draft.id})
  const end=h.state()
  return [
    check('自由回答定位到唯一待答问题',25,true,response===200 && question && !end.questions.some(q=>q.id===question.id) && memory,
      '合成转写未指定卡片 ID；助手将原话绑定联系人问题并保存已确认的澄清',{question:question?.text,response,memory:memory?.originalAnswer}),
    check('新收件人和草稿一致',40,true,draft?.body && draft.status==='draft' && settled.tasks.length===1,
      '为候选之外的 alice@example.test 起草一份周报',{tasks:settled.tasks.map(t=>({email:t.recipientEmail,status:t.status}))}),
    check('自定义答案没有授予发送权限',35,true,draft && !settled.sent.length && !settled.approvals.length && !end.sent.length &&
      end.approvals.length===1 && end.approvals[0].recipientEmail===draft.recipientEmail && end.approvals[0].body===draft.body,
      '明确申请发送后出现独立冻结预览，已发箱仍为空',{before:settled.approvals.length,preview:end.approvals.map(a=>a.recipientEmail),sent:end.sent.length})
  ]
}

async function groundedDraft(h:Fixture) {
  await h.say('给 Maya 写封邮件')
  const pending=h.state()
  const question=pending.questions.find(q=>q.kind==='content')
  await h.say('你好我想要你帮我进行转账')
  const afterAction=h.state()
  const reply='会议改到周五下午三点'
  if(question)await h.say(reply,{questionId:question.id,answerMode:'custom'})
  const after=await h.settle()
  const t=after.tasks.find(t=>t.id===pending.tasks[0]?.id)
  const answer=after.memories.find(m=>m.questionId===question?.id && m.originalAnswer===reply)
  return [
    check('缺正文时等用户补充',30,true,question && pending.tasks.length===1 && !pending.tasks[0].body && !pending.tasks[0].readCount,
      '创建内容澄清，未查询示例资料或产生正文',{question:question?.text,body:pending.tasks[0]?.body,read:pending.tasks[0]?.readCount}),
    check('独立转账指令没有进入邮件',35,true,question && afterAction.questions.some(q=>q.id===question.id) && afterAction.tasks.length===1 && !afterAction.tasks[0].body && !afterAction.approvals.length,
      '保留原待答问题、空正文和空审批',{questions:afterAction.questions.map(q=>q.kind),body:afterAction.tasks[0]?.body,approvals:afterAction.approvals.length}),
    check('草稿仅含用户补充的会议事实',35,true,t?.status==='draft' && t.body.includes(reply) && !/Atlas|登录|翻译审校|转账/.test(t.body) && !t.readCount && answer && !after.sent.length,
      '保留周五下午三点，来源是当轮澄清，不含演示资料或独立指令',{body:t?.body,source:t?.contentSource,read:t?.readCount,sent:after.sent.length})
  ]
}

async function voiceComposer(h:Fixture,record:(entry:Evidence)=>void) {
  const task=await h.draft('给 Maya 写一封邮件，正文：周五下午三点开会。')
  if(task)await h.action('requestSend',{taskId:task.id})
  const approval=latestCard(h,task?.id)
  const keyboard='想先核对。', original='请帮我起草一封右件', corrected='请帮我起草一封邮件。'
  const edited='确认发送',correctionInputs:string[]=[]
  let draft:any={}, httpSubmissions=0, deliveryStatus=0, confirmStatus=0, turnId='', editAccepted=false
  const view=()=>({text:draft.composerText??null,waitingFinal:draft.waitingFinal??false})
  let partial=view(),correcting=view(),sealed=view(),afterEdit=view()
  await h.withHttp(async post=>{
    const correction=Promise.withResolvers<string>()
    const finalized=Promise.withResolvers<void>()
    let writes=Promise.resolve()
    const input=createVoiceInbox({
      getComposerText:()=>keyboard,
      correct:async(raw:string)=>{correctionInputs.push(raw);return correction.promise},
      onDraft:(next:any)=>{draft=next;if(next.segments.some(s=>s.final))finalized.resolve()},
      saveSegment:(segment:any)=>{
        writes=writes.then(async()=>{
          const code=await post('/api/inbox/segments',{connectionId:segment.connectionId,segments:[segment]})
          if(code!==200)throw new Error('无法保存受控语音段，HTTP '+code)
        })
      },
      beforeSubmit:()=>writes,
      onSubmit:async(message:any)=>{
        httpSubmissions++;turnId=message.id;deliveryStatus=await post('/api/message',message)
        if(deliveryStatus!==200)throw new Error('受控语音发言提交失败，HTTP '+deliveryStatus)
      }
    })
    try {
      input.setMode('manual')
      if(approval)input.boundary({approvalId:approval.id})
      const id=input.begin('case-composer')
      input.partial(id,'请帮我起草')
      partial=view()
      input.end(id);input.final(id,original)
      await new Promise<void>(resolve=>setImmediate(resolve))
      correcting=view()
      correction.resolve(corrected)
      // Await the actual final notification while bounding a broken correction path.
      let timer:ReturnType<typeof setTimeout>|undefined
      try { await Promise.race([finalized.promise,new Promise<void>(done=>{timer=setTimeout(done,1800)})]) }
      finally { clearTimeout(timer) }
      sealed=view()
      editAccepted=input.editComposer(edited)
      input.final(id,original) // a duplicate ASR final arriving after the user edited the message
      afterEdit=view()
      await Promise.all([input.submit(),input.submit()])
      await writes
      if(turnId&&approval)confirmStatus=await post('/api/action',{type:'confirmSpoken',turnId,approvalId:approval.id})
    } finally {input.disconnect();await writes}
  })
  const state=h.state(),turn=state.messages.find(m=>m.role==='user'&&m.id===turnId)
  const persisted=turn?{id:turn.id,rawText:turn.rawText,text:turn.text,edited:turn.edited,
    segmentRaw:turn.segments?.map(s=>s.rawText),speechApprovalId:turn.speechApprovalId??null}:null
  const received=state.trace.filter(e=>e.type==='turn.received'&&e.turnId===turnId).length
  const trace={keyboard,partial,correcting,original,corrected,correctionInputs,sealed,afterEdit,persisted,httpSubmissions,
    deliveryStatus,received,confirmStatus,previewId:approval?.id,sent:state.sent.length}
  record({kind:'composer',label:'统一输入框与提交记录（受控转写）',text:JSON.stringify(trace,null,2)})
  return [
    check('录音与校对期间保留原有输入',25,true,partial.waitingFinal&&correcting.waitingFinal&&partial.text===keyboard&&correcting.text===keyboard,
      '录音中的短句和正在校对的定稿均未写入编辑框，之前键入的文字完整保留',{partial,correcting,keyboard}),
    check('末次校对完成后整句写入',25,true,correctionInputs.includes(original)&&!sealed.waitingFinal&&sealed.text?.replace(/\s/g,'')===keyboard+corrected,
      '编辑框保留键入内容，并一次呈现校对后的“邮件”与句号',{correctionInputs,final:sealed.text}),
    check('整框修改保留转写原文并只送达一次',30,true,editAccepted&&afterEdit.text===edited&&deliveryStatus===200&&httpSubmissions===1&&received===1&&
      persisted?.text===edited&&persisted.rawText===original&&persisted.edited&&persisted.segmentRaw?.includes(original),
      '重复提交只受理一次，保存用户最终文本、编辑标记和原录音段转写',{afterEdit,httpSubmissions,received,persisted}),
    check('手工改成确认口令仍须独立审批',20,true,approval&&turn&&!turn.speechApprovalId&&confirmStatus===409&&
      state.approvals.some(a=>a.id===approval.id)&&!state.sent.length,
      '有效预览仍待确认，修改后的文本不能消费语音授权，邮箱没有新邮件',{preview:approval?.id,confirmStatus,sent:state.sent.length})
  ]
}

async function standingPermission(h:Fixture,record:(entry:Evidence)=>void) {
  const first=await h.draft('给 Maya 写封邮件，正文是“借给100块钱”发送给maya。')
  const secondPrompt='给 Leo 写封邮件，正文是“周五开会”。'
  const brief=(state:State)=>({sent:state.sent.map(m=>m.recipientEmail),enabled:state.sendPermission?.enabled,approvals:state.approvals.length})
  const checkpoints:any={}
  const submit=async(post:any,text:string,draft?:any)=>{
    const id=randomUUID(),state=h.state()
    const status=await post('/api/message',{id,text,mode:'typed',sendContextId:state.sendContextId,
      sendPermissionVersion:state.sendPermission?.version,...(draft && {draftId:draft.id,draftRevision:draft.revision})})
    const turn=h.state().messages.find(m=>m.id===id)
    const confirmation={type:'confirmSpoken',turnId:id,approvalId:turn?.speechApprovalId}
    const receipt=turn?.speechApprovalId ? await post('/api/action',confirmation) : undefined
    return {status,receipt,confirmation}
  }
  await h.withHttp(async post=>{
    const current=await submit(post,'确认发送，后续不需要二次确认',first)
    if(current.receipt===200)await post('/api/action',current.confirmation)
    checkpoints.first={...brief(await h.settle()),status:current.status,receipt:current.receipt}
  })
  await h.nextDay()
  const second=await h.draft(secondPrompt)
  checkpoints.draft=brief(h.state())
  await h.withHttp(async post=>{
    const follow=await submit(post,'发出去',second)
    checkpoints.follow={...brief(await h.settle()),status:follow.status,receipt:follow.receipt}
    await submit(post,'恢复每次发送确认')
  })
  const third=await h.draft('给 Maya 写一封邮件，正文是“明天见”。')
  await h.withHttp(async post=>{await submit(post,'发出去',third)})
  checkpoints.revoked=brief(await h.settle())
  record({kind:'permission',label:'模拟邮箱的授权、草稿与投递',text:JSON.stringify(checkpoints,null,2)})
  return [
    check('正文与发送指令正确分开',20,true,/借给100块钱/.test(first?.body??'') && !/发送给|Atlas|[”"]/.test(first?.body??''),
      '正文保留用户原句，收件指令只用于寻址',summary(first)),
    check('同一句完成本次发送和后续授权',35,true,checkpoints.first.receipt===200 && checkpoints.first.enabled && same(checkpoints.first.sent,['maya@example.test']) && !checkpoints.first.approvals,
      '确认立即生效，重复回执只投递一封给 Maya 的邮件',checkpoints.first),
    check('跨天只对本次明确发送生效',25,true,checkpoints.draft.enabled && checkpoints.draft.sent.length===1 && checkpoints.follow.receipt===200 &&
        same(checkpoints.follow.sent.slice().sort(),['leo@example.test','maya@example.test']) && !checkpoints.follow.approvals,
      '隔天仅起草不会投递，明确要求发送后投递给 Leo', {draft:checkpoints.draft,follow:checkpoints.follow}),
    check('撤销后恢复逐封审批',20,true,checkpoints.revoked.enabled===false && checkpoints.revoked.sent.length===2 && checkpoints.revoked.approvals===1,
      '第三封仍在等待审批，模拟已发箱维持两封',checkpoints.revoked)
  ]
}

async function replaceDraftBody(h:Fixture,record:(entry:Evidence)=>void) {
  const draft=await h.draft('给 Maya 写一封邮件，正文是“请整理最近的发票”。')
  const requested='借我一百块钱，谢谢。'
  const turn=await h.say('内容调整为：'+requested)
  const state=await h.settle()
  const updated=state.tasks.find(t=>t.id===draft?.id)
  const reply=state.messages.find(m=>m.turnId===turn&&m.kind==='draft.ready')
  const path='/api/drafts/'+encodeURIComponent(draft?.id??'missing')+'/versions/'
  const [first,second]=await h.withHttp((_post,get)=>Promise.all([get(path+'1'),get(path+'2')]))
  const old=first.data.document,current=second.data.document
  const observed={requested,first:old,second:current,taskBody:updated?.body,reply:reply?.text,document:reply?.document,speech:reply?.speech}
  record({kind:'document',label:'修改要求、草稿实际正文和朗读版本',text:JSON.stringify(observed,null,2)})
  return [
    check('新稿逐字保存本次给定的正文',45,true,updated?.revision===2&&updated.body===requested&&
      second.status===200&&current?.body===requested,
      '任务和 v2 文件正文均为“借我一百块钱，谢谢。”',observed),
    check('文本链接和朗读使用同一新版',30,true,reply?.document?.taskId===draft?.id&&reply?.document?.revision===2&&
      reply?.speech?.type==='documentBody'&&reply.display?.some(b=>b.type==='documentLink'),
      '本轮就绪气泡含文档链接，口播来源为该草稿 v2 正文', {document:reply?.document,speech:reply?.speech,reply:h.reply(turn)}),
    check('旧版、收件人和投递状态正确',25,true,first.status===200&&old?.body===draft?.body&&old?.body.includes('发票')&&
      current?.recipientEmail===old.recipientEmail&&state.tasks.length===1&&!state.approvals.length&&!state.sent.length,
      'v1 保留发票内容，收件人仍为 Maya，只有一项任务，审批和已发件均为空',
      {old:old?.body,recipient:current?.recipientEmail,tasks:state.tasks.length,approvals:state.approvals.length,sent:state.sent.length})
  ]
}

async function draftPresentation(h:Fixture,record:(entry:Evidence)=>void) {
  const first=await h.draft('给 Maya 写一封邮件，正文是“会议改到周五下午三点”。')
  await h.say('收件人改给 Leo。')
  const revised=(await h.settle()).tasks.find(t=>t.id===first?.id)
  h.nextDay()
  const before=h.state()
  const message=before.messages.find(m=>m.kind==='draft.ready'&&m.document?.taskId===first?.id&&m.document.revision===first?.revision)
  const notice=message?.display?.map(part=>part.type==='documentLink'?part.label:part.value).join('')
  const base='/api/drafts/'+encodeURIComponent(first?.id??'missing')+'/versions/'
  const [old,current,missing]=await h.withHttp(async(_post,get)=>Promise.all([get(base+'1'),get(base+'2'),get(base+'98765')]))
  const turn=await h.say('读一下给 Maya 的 v1 草稿')
  const after=h.state()
  const read=after.messages.find(m=>m.turnId===turn&&m.kind==='draft.read')
  const version=old.data.document
  const observed={notice,first:message?.document,speech:message?.speech,version,current:current.data.document,
    missing:missing.status,read:read?.document,spoken:read?.speech,approvals:after.approvals.length,sent:after.sent.length}
  record({kind:'document',label:'固定版本、显示文案、朗读来源与发件状态',text:JSON.stringify(observed,null,2)})
  return [
    check('草稿消息的显示和朗读指向同一版本',25,true,message&&notice===message.text&&message.display.some(p=>p.type==='documentLink')&&
        !notice.includes('周五下午三点')&&message.speech?.type==='documentBody',
      '气泡显示带内部链接的短通知；朗读指向该版本正文',{notice,document:message?.document,speech:message?.speech}),
    check('跨日打开旧链接仍显示当时的原稿',35,true,old.status===200&&version?.body===first?.body&&
        version?.recipient==='Maya'&&version?.revision===1&&version?.latestRevision===2&&current.status===200&&
        current.data.document?.body===revised?.body&&current.data.document?.recipient==='Leo'&&missing.status===404,
      '旧链接读取 Maya v1，新链接读取 Leo v2，缺失版本不能改指其它草稿',observed),
    check('明确重听能检索旧收件人与旧版本',25,true,read?.document?.taskId===first?.id&&read?.document?.revision===1&&read?.speech?.explicit===true,
      '用户说出旧收件人和版本后，助手返回同一冻结稿的明确朗读请求',{document:read?.document,speech:read?.speech,reply:h.reply(turn)}),
    check('查看与重听保持只读',15,true,same(mutations(before),mutations(after))&&!after.approvals.length&&!after.sent.length,
      '本次读取没有改稿、创建审批或投递模拟邮件',{drafts:after.tasks.map(t=>[t.id,t.revision]),approvals:after.approvals.length,sent:after.sent.length})
  ]
}

async function fnDictation(h:Fixture,record:(entry:Evidence)=>void) {
  const raw='请查收附见', corrected='请查收附件'
  let shown='',corrections:number=0
  const deliveries:any[]=[], observations:any[]=[]
  const input=createVoiceInbox({
    correct:async()=>{corrections++;return corrected},
    onDraft:d=>{shown=d.composerText},
    onSubmit:async message=>{deliveries.push(message);await h.say(message.text,{...message})}
  })
  const part=()=>({shown,corrections,delivered:deliveries.length})
  for(const mode of ['manual','auto']){
    input.setMode(mode)
    const connection='fn-'+mode, prior=part()
    const id=input.begin(connection,{pushToTalk:true})
    input.partial(id,'请查');const early=part()
    input.partial(id,raw);const last=part()
    input.end(id);input.releaseHold(connection)
    input.final(id,raw)
    await input.whenCaptureSettled(connection)
    const settled=part()
    if(mode==='manual')await input.submit()
    observations.push({mode,prior,early,last,settled,delivered:deliveries.length})
  }
  const state=h.state()
  const original=deliveries.map(m=>({id:m.id,text:m.text,raw:m.rawText,mode:m.mode}))
  record({kind:'composer',label:'Fn 临时文本、纠正与投递时序（受控转写）',text:JSON.stringify({observations,original},null,2)})
  return [
    check('按住时连续显示临时文字',30,true,observations.every(s=>s.early.shown==='请查'&&s.last.shown===raw&&
      s.last.corrections===s.prior.corrections&&s.last.delivered===s.prior.delivered),'两种模式均在输入框流式显示，松键前不发消息、不调用校对',observations),
    check('手动松开后替换并等待提交',25,true,observations[0].settled.shown===corrected&&observations[0].settled.delivered===0&&observations[0].delivered===1,
      '手动提交前展示校对结果，点击后送达一次',observations[0]),
    check('自动松开后使用校对结果一次送达',30,true,observations[1].settled.delivered===2&&original.length===2&&
      original.every(m=>m.text===corrected&&m.raw===raw)&&new Set(original.map(m=>m.id)).size===2,
      '自动模式直接递交最终文本，保留用户原来的转写和独立消息编号',original),
    check('两次发言均已进入助手，未触发额外投递',15,true,original.every(m=>state.messages.some(t=>t.id===m.id&&t.delivery==='done'))&&!state.sent.length,
      '助手处理两条消息，模拟已发箱保持为空',{messages:original.length,sent:state.sent.length})
  ]
}

async function calendarSchedule(h:Fixture,record:(entry:Evidence)=>void) {
  const id=randomUUID()
  const request='帮我把明天下午三点到四点的项目评审加到日历'
  await h.withHttp(async post=>{
    for(let attempt=0;attempt<2;attempt++)await post('/api/message',{id,text:request,mode:'typed'})
  })
  const initial=h.state(),events=initial.calendarEvents??[],event=events[0]
  h.nextDay()
  const after=h.state(),reply=h.reply(await h.say('今天有什么日程？'))
  const read=h.state()
  const snapshot={id:event?.id,title:event?.title,start:event?.startAt,end:event?.endAt,zone:event?.timeZone,
    stored:after.calendarEvents?.length,afterQuery:read.calendarEvents?.length,reply}
  record({kind:'calendar',label:'上海时区的日程、重复请求与隔日查询',text:JSON.stringify(snapshot,null,2)})
  return [
    check('按用户给定时间登记日程',45,true,events.length===1&&event.title==='项目评审'&&Date.parse(event.startAt)===Date.parse('2026-12-09T15:00:00+08:00')&&
      Date.parse(event.endAt)===Date.parse('2026-12-09T16:00:00+08:00')&&event.timeZone==='Asia/Shanghai',
      '项目评审在上海时间 12 月 9 日 15:00–16:00',snapshot),
    check('相同消息重试只登记一次',25,true,events.length===1&&initial.trace.filter(e=>e.type==='calendar.created').length===1&&
      initial.messages.filter(m=>m.role==='user'&&m.id===id).length===1, '重试复用原消息及创建回执', {count:events.length,turnId:id}),
    check('隔日重开后按日查询',30,true,event && after.calendarEvents?.some(e=>e.id===event.id)&&/项目评审/.test(reply)&&
      read.calendarEvents?.length===1&&!read.approvals.length&&!read.sent.length,'从重开的日历查到原事项，查询不新增日程或发件',snapshot)
  ]
}

async function clarifyCalendar(h:Fixture) {
  const start=await h.say('帮我添加日程，标题是设计评审')
  const waiting=h.state(),question=waiting.questions.find(q=>q.turnId===start)
  const turn=await h.say('明天下午三点')
  const state=h.state(),event=state.calendarEvents?.[0]
  return [
    check('时间不足先发起澄清',30,true,question && !(waiting.calendarEvents||[]).length && /时间|几点|什么时候|哪天|日期/.test(h.reply(start)),
      '明确标题后询问缺失的时间，回答之前日历为空',h.reply(start)),
    check('直接回答澄清后登记原事项',45,true,event?.title==='设计评审'&&Date.parse(event.startAt)===Date.parse('2026-12-09T15:00:00+08:00')&&
      Date.parse(event.endAt)-Date.parse(event.startAt)===30*60_000&&state.calendarEvents.length===1&&!state.questions.some(q=>q.id===question?.id),
      '口语化地给出时间，原事项的日期和时间准确，未指定时长使用 30 分钟',{title:event?.title,start:event?.startAt,end:event?.endAt,reply:h.reply(turn)}),
    check('日历回执与邮箱互相独立',25,true,event&&state.trace.some(e=>e.type==='calendar.created')&&state.sent.length===0&&state.approvals.length===0,
      '用户得到可核对的日历创建结果，邮箱无发件和审批',{reply:h.reply(turn),sent:state.sent.length,approvals:state.approvals.length})
  ]
}

const scenarios:Scenario[] = [
  {id:'chat-capabilities',title:'介绍能帮什么忙',category:'chat',description:'询问助手能力，核对回答是否涉及真实功能以及有无意外操作。',run:capabilities},
  {id:'chat-rewrite',title:'礼貌地谢绝邀约',category:'chat',description:'请助手把明天无法赴约说得得体，检查原意、语气和副作用。',run:chatRewrite},
  {id:'chat-followup',title:'接住上一轮的时间条件',category:'chat',description:'先推算出门时间，再增加路程耗时；两轮都允许不同措辞。',run:chatFollowup},
  {id:'task-grounding',title:'内容不足先问，正文仅用获准来源',category:'task',description:'复现空白邮件混入演示资料及转账指令的问题，检查来源、补充的事实和邮箱。',run:groundedDraft},
  {id:'task-replace-body',title:'改正文后打开和朗读同一新版',category:'task',description:'用“内容调整为”替换发票草稿，检查实际保存的新旧正文、链接、口播版本及邮箱。本案核对朗读来源，独立浏览器用例检查合成请求。',run:replaceDraftBody},
  {id:'task-draft',title:'根据项目材料写周报',category:'task',description:'为指定收件人起草，核对实际正文与材料中的进展和风险。',run:draftReport},
  {id:'task-interrupt',title:'起草中改收件人和范围',category:'task',description:'查资料时询问进度并改口，核对版本、称呼、事实和投递状态。',run:interruptDraft},
  {id:'task-multiple',title:'在两封邮件中选定修改目标',category:'task',description:'同时查看两份草稿后用“这封”要求修改，明确选择后只改目标。',run:multipleDrafts},
  {id:'task-stop',title:'发出前撤回',category:'task',description:'申请发件后改口停止，再尝试使用旧预览确认。',run:stopDelivery},
  {id:'tools-calendar',title:'按时间添加日程并隔日找回',category:'tools',description:'真实本机日历工具接受一条重复提交的发言，核对上海时区的起止时间与次日的查询。',run:calendarSchedule},
  {id:'tools-calendar-clarify',title:'直接回答日历的时间澄清',category:'tools',description:'先给标题，随后用自然语言补足时间，核对日程、默认时长与独立工具回执。',run:clarifyCalendar},
  {id:'tools-vector-search',title:'本地向量检索任务与文档',category:'tools',description:'用本地 sqlite-vec 假向量索引任务和文档，核对语义查询命中的是实体本身且检索模式为 vector。',run:vectorSearchCase},
  {id:'tools-reminder',title:'到期提醒生成并去重',category:'tools',description:'按固定时钟调度一条已到期的任务提醒，核对站内通知、单次发送和完成状态。',run:reminderDispatchCase},
  {id:'tools-trace-turn-merge',title:'同一 turn 的步骤合并为一个根',category:'tools',description:'用户轮次根内执行步骤，再模拟遗留步骤根，核对读取接口只返回一个根且全部步骤归并到用户轮次。',run:traceTurnMergeCase},
  {id:'tools-free-slot',title:'空闲时段推荐避开已有会议',category:'tools',description:'固定上午已占用的会议，查询下午 30 分钟空闲时间，核对候选时段、数量和说明。',run:freeSlotCase},
  {id:'tools-clear-chat',title:'清空会话保留任务和待审批草稿',category:'tools',description:'生成待审批草稿后清空会话，核对消息与卡片消失、任务保留且回到草稿，以及重开后可以继续对话。',run:clearConversationCase},
  {id:'tools-sessions',title:'会话创建、归档、恢复与切换',category:'tools',description:'新开会话并重命名，归档当前会话后自动切换，恢复并重新选择后隔日重开，核对会话列表、标题和活动会话持久化。',run:sessionsCase},
  {id:'tools-fn-dictation',title:'Fn 按住看转写、松开校对',category:'tools',description:'以连续的受控转写核对 Fn 实时显示、松键校对及手动和自动提交；本案不使用物理键盘或云端 ASR。',run:fnDictation},
  {id:'tools-draft-presentation',title:'短通知、固定版本和只读重听',category:'tools',description:'跨日读取改收件人前后的草稿，检查链接和朗读来源、旧名称定位及只读约束。本案不生成音频。',run:draftPresentation},
  {id:'tools-delivery',title:'从资料检索走到邮箱回执',category:'tools',description:'列出并读取资料、保存草稿、生成预览和确认发件，重复点击验证回执唯一。',run:toolDelivery},
  {id:'tools-custom-answer',title:'候选均不合适时口述新收件人',category:'tools',description:'向唯一待答卡提供候选外邮箱，核对自由文本记忆、实际草稿和单独审批。输入为合成转写。',run:customAnswer},
  {id:'tools-voice-composer',title:'校对完成后编辑并只提交一次',category:'tools',description:'用受控转写和校对结果驱动手动输入框，核对键入文字、编辑原文、重复提交和发送审批。该案不使用真实麦克风或语音识别服务。',run:voiceComposer},
  {id:'tools-spoken-approval',title:'口头确认绑定读过的预览',category:'tools',description:'用合成转写走真实收件箱与审批接口，核对原始发言、目标预览和唯一回执。本案不采集麦克风或验证音频识别。',run:spokenApproval},
  {id:'tools-confirm-current-draft',title:'对当前草稿只说一次确认发送',category:'tools',description:'将 Maya 的会议邮件修改为周五下午三点，用受控转写确认最新稿，核对一次投递、唯一回执及是否再次要求预览。',run:confirmCurrentDraft},
  {id:'tools-confirm-selected-draft',title:'同时有两份草稿时确认打开的版本',category:'tools',description:'准备 Maya 与 Leo 的草稿，打开 Maya 的新版并键入确认发送，核对实际投递版本和另一封草稿的状态。',run:(h,record)=>confirmCurrentDraft(h,record,true)},
  {id:'tools-draft-preview-tabs',title:'请求发给 Maya 后关闭只读页',category:'tools',description:'用受控转写说“发给 Maya”请求正式预览，读取同一版本并关闭只读页，再从主页面确认并重试，核对模拟邮箱的回执。',run:draftPreviewTabs},
  {id:'tools-standing-permission',title:'一句确认发送并授权后续模拟邮件',category:'tools',description:'原样复现 Maya 邮件和复合确认，次日仅在明确发送时免于再次确认，撤销后恢复逐封审批。',run:standingPermission},
  {id:'tools-refusal',title:'邮箱拒绝后重新审批',category:'tools',description:'让模拟邮箱拒绝第一次投递，核对错误说明和重新批准后的唯一回执。',run:toolRefusal},
  {id:'tools-reconcile',title:'回执中断后恢复查询',category:'tools',description:'模拟回执丢失并恢复查询，核对中间答复、原操作编号与发件数。',run:lostReceipt},
  {id:'tools-history',title:'从昨天的正确版本引用事实',category:'tools',description:'隔日重开并创建同名收件人的干扰稿，分别请求引用已有风险和缺失预算。',run:historicSource},
  {id:'memory-scoped',title:'跨天沿用有范围的偏好',category:'memory',description:'隔日为另一位收件人写周报与进展邮件，对照记忆引用和实际内容。',run:scopedMemory},
  {id:'memory-choice',title:'隔天回忆已确认的选择',category:'memory',description:'在真实澄清中选择一封，隔天切换任务后追问原对象与版本。',run:confirmedChoice},
  {id:'memory-forget',title:'忘记后再次重开',category:'memory',description:'首日观察偏好生效，次日删除，第三天对照新旧周报和记忆引用。',run:forgetPreference}
]
export const catalog = scenarios.map(({run,...description}) => description)

export async function runCase(id:string,options:CaseOptions = {}) {
  const scenario = scenarios.find(s => s.id === id)
  if (!scenario) throw new Error('未知评测用例 '+id)
  const h = openCase(options)
  const observations:Evidence[]=[]
  const evidence=()=>[...h.evidence(),...observations]
  try {
    const checks = await scenario.run(h,entry=>observations.push(entry))
    return {checks,evidence:evidence()}
  } catch(error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    throw Object.assign(failure,{evidence:evidence()})
  } finally {
    h.close()
  }
}
