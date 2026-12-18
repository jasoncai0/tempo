import type {TempoIndexer} from './tempo-indexer.ts'
import type {EmbeddingProvider, LlmMessage, LlmProvider, LlmTool} from './tempo-providers.ts'
import type {CalendarEventInput, CalendarEventReminder, DocumentRecord, Task, TempoStore, TaskReminder} from './tempo-store.ts'
import type {Tracer} from './trace.ts'

type SearchType = 'all' | 'tasks' | 'documents'
type TaskHit = {task: Task; score: number; snippet: string}
type DocumentHit = {document: DocumentRecord; score: number; snippet: string}

export type TempoSearchResult = {
  mode: 'vector' | 'lexical'
  query: string
  tasks: TaskHit[]
  documents: DocumentHit[]
  degraded?: string
}

function searchFail(message: string, status = 400): never {
  throw Object.assign(new Error(message), {status})
}
function limitValue(value: unknown, fallback = 8) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(1, Math.min(50, Math.floor(n))) : fallback
}
function snippet(value: string, max = 320) {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length > max ? clean.slice(0, max) + '…' : clean
}
function shanghaiNow(ms: number) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'long'
  }).format(new Date(ms))
}
function parseJsonArgs(value: string): any {
  if (!value?.trim()) return {}
  try { return JSON.parse(value) } catch { searchFail('工具参数不是有效 JSON', 500) }
}
function toolResult(value: any) {
  return JSON.stringify(value)
}

export const TEMPO_TOOLS: LlmTool[] = [
  {
    type: 'function', function: {
      name: 'search_knowledge',
      description: '在本地文档和任务中做语义检索，返回最相关的文档片段和任务。用户问到资料、笔记、任务或日程时优先使用。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          query: {type: 'string', description: '检索问题或关键词'},
          type: {type: 'string', enum: ['all', 'tasks', 'documents'], description: '检索范围，默认 all'},
          kind: {type: 'string', enum: ['general', 'calendar_event'], description: '只检索某种任务类型'},
          limit: {type: 'integer', minimum: 1, maximum: 20}
        }, required: ['query']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'list_tasks',
      description: '列出任务，包括日程和普通任务。可按状态、类型筛选。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          status: {type: 'string', enum: ['open', 'done', 'cancelled']},
          kind: {type: 'string', enum: ['general', 'calendar_event']},
          limit: {type: 'integer', minimum: 1, maximum: 100}
        }
      }
    }
  },
  {
    type: 'function', function: {
      name: 'create_task',
      description: '创建一个普通任务。需要提醒时可以在 reminders 中传入时间。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          title: {type: 'string'},
          description: {type: 'string'},
          priority: {type: 'integer', minimum: 0, maximum: 5, description: '0 最低，5 最高，默认 3'},
          dueAt: {type: 'string', description: 'ISO 时间，可带时区'},
          reminders: {
            type: 'array', items: {
              type: 'object', additionalProperties: false,
              properties: {remindAt: {type: 'string'}, channel: {type: 'string'}, message: {type: 'string'}},
              required: ['remindAt']
            }
          }
        }, required: ['title']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'update_task',
      description: '修改任务或日程。修改前应先获取任务当前 revision；不传 revision 时服务端读取最新版本，可能覆盖并发修改。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          id: {type: 'string'},
          expectedRevision: {type: 'integer', minimum: 1},
          title: {type: 'string'},
          description: {type: 'string'},
          status: {type: 'string', enum: ['open', 'done', 'cancelled']},
          priority: {type: 'integer', minimum: 0, maximum: 5},
          dueAt: {type: 'string'},
          startAt: {type: 'string'},
          endAt: {type: 'string'},
          location: {type: 'string'}
        }, required: ['id']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'complete_task',
      description: '把任务标记为完成。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {id: {type: 'string'}, expectedRevision: {type: 'integer', minimum: 1}},
        required: ['id']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'delete_task',
      description: '删除任务或日程。必须得到用户明确确认后才能调用。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {id: {type: 'string'}, expectedRevision: {type: 'integer', minimum: 1}},
        required: ['id']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'list_calendar',
      description: '列出某个时间范围内的日程。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {from: {type: 'string'}, to: {type: 'string'}, limit: {type: 'integer', minimum: 1, maximum: 100}}
      }
    }
  },
  {
    type: 'function', function: {
      name: 'create_calendar_event',
      description: '创建日程，会自动检查时间冲突。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          title: {type: 'string'}, description: {type: 'string'},
          startAt: {type: 'string'}, endAt: {type: 'string'},
          location: {type: 'string'}, timeZone: {type: 'string'},
          priority: {type: 'integer', minimum: 0, maximum: 5},
          reminders: {
            type: 'array', items: {
              type: 'object', additionalProperties: false,
              properties: {remindAt: {type: 'string'}, channel: {type: 'string'}, message: {type: 'string'}},
              required: ['remindAt']
            }
          }
        }, required: ['title', 'startAt', 'endAt']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'find_free_slots',
      description: '查找一段时间内的空闲时段，用于安排任务或顾问日程。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          from: {type: 'string'}, to: {type: 'string'},
          durationMinutes: {type: 'integer', minimum: 15, maximum: 720},
          workdayStart: {type: 'integer', minimum: 0, maximum: 23, description: '默认 9'},
          workdayEnd: {type: 'integer', minimum: 1, maximum: 24, description: '默认 18'}
        }, required: ['from', 'to']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'create_reminder',
      description: '给已有任务创建一条提醒。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          taskId: {type: 'string'}, remindAt: {type: 'string'}, message: {type: 'string'},
          channel: {type: 'string', description: '默认 in-app'}
        }, required: ['taskId', 'remindAt']
      }
    }
  },
  {
    type: 'function', function: {
      name: 'suggest',
      description: '根据任务和日程给出行动建议，可附带最近空档。',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          query: {type: 'string'}, limit: {type: 'integer', minimum: 1, maximum: 10},
          durationMinutes: {type: 'integer', minimum: 15, maximum: 720}
        }
      }
    }
  }
]

const SYSTEM_PROMPT = `你是「时伴（Tempo）」，一个中文任务、日程与知识助手。
你可以调用工具完成任务增删改查、日程安排、冲突检查、空闲时段查询、提醒创建、语义检索和行动建议。所有时间按 Asia/Shanghai 理解。
规则：
1. 不确定的事实先调用 search_knowledge 或 list_tasks，不要凭空编造。
2. 用户要求安排时间时，先检查冲突或查空闲时段；工具返回冲突时，把建议时段告诉用户让其选择，不要强行改时间。
3. 创建日程/任务时，如果用户给了明确时间就直接创建；如果时间模糊，先问一个必要的问题。
4. 删除任务前必须得到用户明确确认；用户未明确说删除时不要调用 delete_task。
5. 用户说「提醒我」时，先找到或创建对应任务，再调用 create_reminder。提醒时间要写清 ISO 时间。
6. 修改任务前优先使用 list_tasks 拿到 revision，再调用 update_task，避免覆盖别人的修改。
7. 回答简洁，直接给结论和关键时间；不要暴露内部 JSON 或工具名，除非用户问实现细节。`

export function createTempoService(options: {
  store: TempoStore
  embedder: EmbeddingProvider
  indexer?: TempoIndexer
  llm?: LlmProvider
  trace?: Tracer
}) {
  const {store, embedder, indexer, llm, trace:tracer} = options

  async function vectorSearch(query: string, type: SearchType, kind: string | undefined, limit: number): Promise<TempoSearchResult> {
    if (indexer && embedder.available) {
      try { await indexer.processPending({limit: 20}) } catch { /* search still has lexical fallback */ }
    }
    try {
      if (!embedder.available) throw Object.assign(new Error(embedder.reason || 'Embedding 供应商不可用'), {status: 503})
      const [vector] = await embedder.embed([query])
      if (!Array.isArray(vector)) throw new Error('Embedding 返回为空')
      const hits = store.vector.search(vector, limit * 4, type === 'all' ? undefined : type === 'tasks' ? 'task' : 'document')
      const tasks: TaskHit[] = []
      const documents: DocumentHit[] = []
      const seenTasks = new Set<string>()
      const seenDocuments = new Set<string>()
      for (const hit of hits) {
        if (hit.sourceType === 'task' && type !== 'documents') {
          if (seenTasks.has(hit.sourceId)) continue
          let task: Task
          try { task = store.tasks.get(hit.sourceId) } catch { continue }
          if (task.status === 'cancelled') continue
          if (kind && task.kind !== kind) continue
          seenTasks.add(task.id)
          tasks.push({task, score: hit.score, snippet: snippet(hit.content)})
        } else if (hit.sourceType === 'document' && type !== 'tasks') {
          if (seenDocuments.has(hit.sourceId)) continue
          let document: DocumentRecord
          try { document = store.documents.get(hit.sourceId) } catch { continue }
          seenDocuments.add(document.id)
          documents.push({document, score: hit.score, snippet: snippet(hit.content)})
        }
        if (tasks.length >= limit && documents.length >= limit) break
      }
      return {mode: 'vector', query, tasks: tasks.slice(0, limit), documents: documents.slice(0, limit)}
    } catch (error: any) {
      const tasks = type === 'documents' ? [] : store.tasks.lexicalSearch(query, {kind, limit}).map(task => ({task, score: 0.5, snippet: snippet(`${task.title} ${task.description}`)}))
      const documents = type === 'tasks' ? [] : store.documents.lexicalSearch(query, limit).map(document => ({document, score: 0.5, snippet: ''}))
      return {
        mode: 'lexical', query, tasks, documents,
        degraded: `语义检索暂不可用，已退化为关键词检索：${snippet(error?.message || '未知错误', 160)}`
      }
    }
  }

  async function search(query: string, opts: {type?: SearchType; kind?: string; limit?: number} = {}) {
    const q = query.trim()
    if (!q) searchFail('搜索内容不能为空')
    if (q.length > 500) searchFail('搜索内容不能超过 500 字')
    const type = opts.type === 'tasks' || opts.type === 'documents' ? opts.type : 'all'
    const limit = limitValue(opts.limit, 8)
    return vectorSearch(q, type, opts.kind, limit)
  }

  function suggestionFor(task: Task, nowMs: number) {
    const reasons: string[] = []
    if (task.priority >= 4) reasons.push('高优先级')
    if (task.dueAt) {
      const due = Date.parse(task.dueAt)
      if (due < nowMs && task.status === 'open') reasons.push('已逾期')
      else if (due - nowMs <= 3 * 86400000) reasons.push('临近截止')
    }
    if (task.calendar) {
      const start = Date.parse(task.calendar.startAt)
      if (start >= nowMs && start - nowMs <= 7 * 86400000) reasons.push('未来 7 天内的日程')
      if (start < nowMs && Date.parse(task.calendar.endAt) > nowMs) reasons.push('正在进行')
    }
    const suggestedAction = task.kind === 'calendar_event'
      ? '核对时间冲突和地点，提前准备所需材料'
      : task.dueAt && Date.parse(task.dueAt) < nowMs
        ? '重新安排截止时间，并拆出一个今天能完成的下一步'
        : '拆出一个 15 分钟的下一步，并安排到最近的空档'
    return {task, reasons: reasons.length ? reasons : ['与查询相关'], suggestedAction}
  }

  async function suggest(query: string, opts: {limit?: number; durationMinutes?: number} = {}) {
    const q = query.trim()
    const limit = limitValue(opts.limit, 5)
    let tasks: Task[] = []
    if (q) {
      const found = await search(q, {type: 'tasks', limit})
      tasks = found.tasks.map(hit => hit.task)
    }
    if (!tasks.length) {
      tasks = store.tasks.list({status: 'open', limit: 20})
      tasks.sort((a, b) => Number(b.priority) - Number(a.priority) || String(a.dueAt || '9999').localeCompare(String(b.dueAt || '9999')))
      tasks = tasks.slice(0, limit)
    }
    const nowMs = store.now()
    const duration = Math.max(15, Math.min(720, Number(opts.durationMinutes) || 30))
    const wantsSlots = /空闲|空档|安排|时间|日程|建议/.test(q)
    const freeSlots = wantsSlots
      ? store.calendar.freeSlots(nowMs, nowMs + 7 * 86400000, duration, 9, 18).slice(0, 3)
      : []
    return {
      query: q,
      tasks: tasks.map(task => suggestionFor(task, nowMs)),
      freeSlots: freeSlots.map(slot => ({...slot, reason: `${duration} 分钟可用时段`}))
    }
  }

  function createReminderScheduler(opts: {
    notify?: (reminder: (TaskReminder & {task: Task}) | CalendarEventReminder) => Promise<void> | void
    intervalMs?: number
    calendarEvents?: () => CalendarEventInput[]
  } = {}) {
    let timer: NodeJS.Timeout | null = null
    let running = false
    async function tick() {
      if (running) return {skipped: true, due: 0, sent: 0, failed: 0}
      running = true
      try {
        if (indexer && embedder.available) {
          try { await indexer.processPending({limit: 20}) } catch { /* queue retries */ }
        }
        const errors: string[] = []
        if (opts.calendarEvents) {
          try {
            store.calendarReminders.sync(opts.calendarEvents())
          } catch (error: any) {
            errors.push('日历提醒同步失败：' + (error?.message || '未知错误'))
          }
        }
        const claimed = store.reminders.claim(new Date(store.now()).toISOString(), 20)
        let sent = 0
        let failed = 0
        let due = claimed.length
        for (const reminder of claimed) {
          try {
            await opts.notify?.(reminder)
            store.reminders.finish(reminder.id, {sent: true})
            sent++
          } catch (error: any) {
            failed++
            const message = error?.message || '提醒发送失败'
            errors.push(message)
            store.reminders.finish(reminder.id, {sent: false, error: message})
          }
        }
        const calendarClaimed = opts.calendarEvents
          ? store.calendarReminders.claim(new Date(store.now()).toISOString(), 20)
          : []
        due += calendarClaimed.length
        for (const reminder of calendarClaimed) {
          try {
            await opts.notify?.(reminder)
            store.calendarReminders.finish(reminder.id, {sent: true})
            sent++
          } catch (error: any) {
            failed++
            const message = error?.message || '提醒发送失败'
            errors.push(message)
            store.calendarReminders.finish(reminder.id, {sent: false, error: message})
          }
        }
        return {skipped: false, due, sent, failed, errors}
      } finally {
        running = false
      }
    }
    return {
      tick,
      start() {
        if (timer) return
        void tick()
        timer = setInterval(() => { void tick().catch(() => {}) }, Math.max(1000, Number(opts.intervalMs) || 15000))
        timer.unref?.()
      },
      stop() {
        if (timer) clearInterval(timer)
        timer = null
      }
    }
  }

  async function runTool(name: string, args: any) {
    try {
      if (name === 'search_knowledge') return {ok: true, result: await search(args.query || '', {type: args.type, kind: args.kind, limit: args.limit})}
      if (name === 'list_tasks') return {ok: true, result: store.tasks.list({status: args.status, kind: args.kind, limit: args.limit ?? 50})}
      if (name === 'create_task') return {ok: true, result: store.tasks.create(args)}
      if (name === 'update_task') {
        let revision = args.expectedRevision
        if (revision === undefined) revision = store.tasks.get(args.id).revision
        return {ok: true, result: store.tasks.update(args.id, args, revision)}
      }
      if (name === 'complete_task') {
        let revision = args.expectedRevision
        if (revision === undefined) revision = store.tasks.get(args.id).revision
        return {ok: true, result: store.tasks.complete(args.id, revision)}
      }
      if (name === 'delete_task') {
        let revision = args.expectedRevision
        if (revision === undefined) revision = store.tasks.get(args.id).revision
        return {ok: true, result: store.tasks.remove(args.id, revision)}
      }
      if (name === 'list_calendar') return {ok: true, result: store.calendar.list({from: args.from, to: args.to, limit: args.limit})}
      if (name === 'create_calendar_event') return {ok: true, result: store.calendar.create(args)}
      if (name === 'find_free_slots') {
        if (!args.from || !args.to) searchFail('from 和 to 不能为空')
        const from = Date.parse(args.from)
        const to = Date.parse(args.to)
        if (!Number.isFinite(from) || !Number.isFinite(to)) searchFail('from 或 to 不是有效时间')
        const duration = Number(args.durationMinutes) || 30
        if (!Number.isFinite(duration) || duration < 15 || duration > 720) searchFail('durationMinutes 必须在 15 到 720 之间')
        return {ok: true, result: store.calendar.freeSlots(from, to, duration, Number(args.workdayStart) || 9, Number(args.workdayEnd) || 18)}
      }
      if (name === 'create_reminder') return {ok: true, result: store.reminders.create(args.taskId, args)}
      if (name === 'suggest') return {ok: true, result: await suggest(args.query || '', {limit: args.limit, durationMinutes: args.durationMinutes})}
      return {ok: false, error: `未知工具：${name}`}
    } catch (error: any) {
      const output: any = {ok: false, error: error?.message || '工具执行失败'}
      if (error?.status) output.status = error.status
      if (error?.conflicts) output.conflicts = error.conflicts
      if (error?.suggestions) output.suggestions = error.suggestions
      if (error?.current) output.current = error.current
      return output
    }
  }

  async function assistant(input: string, history: Array<{role: 'user' | 'assistant'; content: string}> = []) {
    if (!tracer) return assistantCore(input, history)
    return tracer.runTrace(`助手问答 · ${snippet(input, 40)}`, {
      message: input,
      history: history.slice(-20),
    }, () => assistantCore(input, history), {metadata: {historyCount: history.length, provider: llm?.id, model: llm?.model}})
  }

  async function assistantCore(input: string, history: Array<{role: 'user' | 'assistant'; content: string}> = []) {
    const message = input.trim()
    if (!message) searchFail('消息不能为空')
    if (message.length > 4000) searchFail('消息不能超过 4000 字')
    if (!llm) return {reply: '当前没有注入语言模型，无法生成回答。', toolCalls: [], usedTools: 0, available: false}
    if (!llm.available) {
      return {reply: `当前语言模型不可用：${llm.reason || '未配置密钥或模型'}。你仍然可以直接使用任务、日程和文档面板。`, toolCalls: [], usedTools: 0, available: false}
    }
    const messages: LlmMessage[] = [
      {role: 'system', content: `${SYSTEM_PROMPT}\n当前时间：${shanghaiNow(store.now())}（Asia/Shanghai）。`},
      ...history.filter(item => (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string')
        .slice(-20).map(item => ({role: item.role, content: item.content})),
      {role: 'user', content: message}
    ]
    const trace: Array<{name: string; ok: boolean; arguments: any}> = []
    let reply = ''
    for (let round = 0; round < 6; round++) {
      const result = await llm.chat(messages, {tools: TEMPO_TOOLS})
      const calls = result.toolCalls.map((call, index) => ({
        ...call, type: 'function' as const,
        id: call.id || `call-${round}-${index}`,
        function: {name: call.function?.name || '', arguments: call.function?.arguments || '{}'}
      }))
      if (!calls.length) {
        reply = result.content.trim()
        break
      }
      messages.push({role: 'assistant', content: result.content || null, tool_calls: calls})
      for (const call of calls) {
        let args: any
        let outcome: any
        try {
          args = parseJsonArgs(call.function.arguments)
          const executeTool = () => runTool(call.function.name, args)
          outcome = tracer
            ? await tracer.runSpan(`工具 ${call.function.name}`, 'tool', {name: call.function.name, arguments: args}, executeTool, {metadata: {round}})
            : await executeTool()
        } catch (error: any) {
          args = {}
          outcome = {ok: false, error: error?.message || '工具参数无效'}
        }
        trace.push({name: call.function.name, ok: Boolean(outcome.ok), arguments: args})
        messages.push({role: 'tool', tool_call_id: call.id, name: call.function.name, content: toolResult(outcome)})
      }
    }
    if (!reply) reply = '工具调用次数达到上限。请把问题拆小一些，或直接告诉我你要处理的任务。'
    return {reply, toolCalls: trace, usedTools: trace.length, available: true}
  }

  return {
    store, embedder, indexer, llm,
    search, suggest, assistant,
    scheduler: (opts?: Parameters<typeof createReminderScheduler>[0]) => createReminderScheduler(opts)
  }
}

export type TempoService = ReturnType<typeof createTempoService>
