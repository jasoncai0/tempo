import type {IncomingMessage, ServerResponse} from 'node:http'
import {readInput, json, fail} from './http.ts'
import type {ProviderRegistry} from './tempo-providers.ts'
import type {TempoService} from './tempo-service.ts'
import type {WorkspaceFiles} from './workspace-files.ts'

const BODY_LIMIT = 16 * 1024 * 1024

async function readJsonBody(req: IncomingMessage, maxBytes = BODY_LIMIT): Promise<Record<string, any>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415, '请使用 JSON 提交')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) fail(413, '请求体超过 16 MB 上限')
    chunks.push(chunk)
  }
  let value: any
  try { value = JSON.parse(Buffer.concat(chunks).toString()) } catch { fail(400, '输入格式无效') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '输入格式无效')
  return value
}

function intParam(value: string | null, fallback: number, min: number, max: number) {
  if (value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}
function idPart(value: string) {
  try { return decodeURIComponent(value) } catch { fail(400, '编号无效') }
}
function errorResult(error: any) {
  const status = Number(error?.status || 500)
  return {
    status: status >= 400 && status <= 599 ? status : 500,
    error: status >= 400 && status < 500 || status === 502 || status === 503 ? String(error?.message || '操作失败') : '这一步暂时无法完成，请稍后重试',
    ...(error?.conflicts ? {conflicts: error.conflicts} : {}),
    ...(error?.suggestions ? {suggestions: error.suggestions} : {}),
    ...(error?.current ? {current: error.current} : {})
  }
}

type WorkspaceOption = WorkspaceFiles & {sync?: () => Promise<void>; schedule?: () => void}

export function createTempoHttp(service: TempoService, providers: ProviderRegistry, options: {scheduler?: ReturnType<TempoService['scheduler']>; workspace?: WorkspaceOption} = {}) {
  const store = service.store
  const fallbackScheduler = options.scheduler

  async function route(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<boolean> {
    if (!path.startsWith('/api/tempo/')) return false
    const method = req.method || 'GET'
    try {
      if (path === '/api/tempo/providers' && method === 'GET') {
        return reply(res, 200, {providers: providers.describe()})
      }
      if (path === '/api/tempo/workspace-files' && method === 'GET') {
        if (!options.workspace) return reply(res, 200, {root: '', items: [], truncated: false})
        await options.workspace.sync?.()
        return reply(res, 200, await options.workspace.list())
      }
      if (path === '/api/tempo/workspace-files/content' && method === 'GET') {
        if (!options.workspace) fail(503, '用户工作区尚未配置')
        const filePath = url.searchParams.get('path') || ''
        if (!filePath) fail(400, '缺少文件路径')
        return reply(res, 200, await options.workspace.read(filePath))
      }
      if (path === '/api/tempo/state' && method === 'GET') {
        return reply(res, 200, {
          tasks: store.tasks.list({limit: 200}),
          documents: store.documents.list(100),
          reminders: store.reminders.list(),
          notifications: store.reminders.notifications(20),
          providers: providers.describe(),
          serverTime: new Date(store.now()).toISOString()
        })
      }
      if (path === '/api/tempo/search' && method === 'GET') {
        const q = url.searchParams.get('q') || ''
        const type = url.searchParams.get('type') || 'all'
        const kind = url.searchParams.get('kind') || undefined
        return reply(res, 200, await service.search(q, {type: type as any, kind, limit: intParam(url.searchParams.get('limit'), 8, 1, 20)}))
      }
      if (path === '/api/tempo/suggest' && method === 'POST') {
        const input = await readJsonBody(req)
        return reply(res, 200, await service.suggest(input.query || '', {limit: input.limit, durationMinutes: input.durationMinutes}))
      }
      if (path === '/api/tempo/assistant' && method === 'POST') {
        const input = await readJsonBody(req)
        return reply(res, 200, await service.assistant(input.message, Array.isArray(input.history) ? input.history : []))
      }

      if (path === '/api/tempo/tasks') {
        if (method === 'GET') {
          const kind = url.searchParams.get('kind') || undefined
          const status = url.searchParams.get('status') || undefined
          const q = url.searchParams.get('q') || undefined
          return reply(res, 200, {tasks: store.tasks.list({kind, status, q, limit: intParam(url.searchParams.get('limit'), 100, 1, 500)})})
        }
        if (method === 'POST') return reply(res, 201, {task: store.tasks.create(await readJsonBody(req))})
      }
      const taskComplete = path.match(/^\/api\/tempo\/tasks\/([^/]+)\/complete$/)
      if (taskComplete && method === 'POST') {
        const input = await readJsonBody(req)
        return reply(res, 200, {task: store.tasks.complete(idPart(taskComplete[1]), Number(input.expectedRevision))})
      }
      const taskMatch = path.match(/^\/api\/tempo\/tasks\/([^/]+)$/)
      if (taskMatch) {
        const id = idPart(taskMatch[1])
        if (method === 'GET') return reply(res, 200, {task: store.tasks.get(id)})
        if (method === 'PATCH') {
          const input = await readJsonBody(req)
          return reply(res, 200, {task: store.tasks.update(id, input, Number(input.expectedRevision))})
        }
        if (method === 'DELETE') {
          return reply(res, 200, store.tasks.remove(id, Number(url.searchParams.get('expectedRevision'))))
        }
      }

      if (path === '/api/tempo/calendar' && method === 'GET') {
        return reply(res, 200, {events: store.calendar.list({
          from: url.searchParams.get('from') || undefined,
          to: url.searchParams.get('to') || undefined,
          limit: intParam(url.searchParams.get('limit'), 100, 1, 500)
        })})
      }
      if (path === '/api/tempo/calendar' && method === 'POST') {
        return reply(res, 201, {event: store.calendar.create(await readJsonBody(req))})
      }
      if (path === '/api/tempo/calendar/conflicts' && method === 'GET') {
        const startAt = url.searchParams.get('startAt') || ''
        const endAt = url.searchParams.get('endAt') || ''
        if (!startAt || !endAt) fail(400, '需要 startAt 和 endAt')
        const from = Date.parse(startAt), to = Date.parse(endAt)
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) fail(400, '时间范围无效')
        const conflicts = store.calendar.conflicts(new Date(from).toISOString(), new Date(to).toISOString(), url.searchParams.get('excludeId') || undefined)
        const suggestions = store.calendar.freeSlots(from - 86400000, to + 86400000, Math.max(15, Math.round((to - from) / 60000)), 8, 22)
        return reply(res, 200, {conflicts, suggestions})
      }
      if (path === '/api/tempo/calendar/free-slots' && method === 'GET') {
        const from = Date.parse(url.searchParams.get('from') || '')
        const to = Date.parse(url.searchParams.get('to') || '')
        if (!Number.isFinite(from) || !Number.isFinite(to)) fail(400, '需要 from 和 to')
        const duration = intParam(url.searchParams.get('durationMinutes'), 30, 15, 720)
        const workdayStart = intParam(url.searchParams.get('workdayStart'), 9, 0, 23)
        const workdayEnd = intParam(url.searchParams.get('workdayEnd'), 18, 1, 24)
        return reply(res, 200, {slots: store.calendar.freeSlots(from, to, duration, workdayStart, workdayEnd)})
      }

      if (path === '/api/tempo/reminders') {
        if (method === 'GET') return reply(res, 200, {reminders: store.reminders.list(url.searchParams.get('taskId') || undefined)})
        if (method === 'POST') {
          const input = await readJsonBody(req)
          return reply(res, 201, {reminder: store.reminders.create(input.taskId, input)})
        }
      }
      const reminderAction = path.match(/^\/api\/tempo\/reminders\/([^/]+)\/(snooze|cancel)$/)
      if (reminderAction && method === 'POST') {
        const id = idPart(reminderAction[1])
        if (reminderAction[2] === 'cancel') return reply(res, 200, store.reminders.cancel(id))
        const input = await readJsonBody(req)
        return reply(res, 200, {reminder: store.reminders.snooze(id, Number(input.minutes))})
      }
      if (path === '/api/tempo/notifications' && method === 'GET') {
        return reply(res, 200, {notifications: store.reminders.notifications(intParam(url.searchParams.get('limit'), 50, 1, 200))})
      }
      const notificationRead = path.match(/^\/api\/tempo\/notifications\/([^/]+)\/read$/)
      if (notificationRead && method === 'POST') return reply(res, 200, store.reminders.readNotification(idPart(notificationRead[1])))

      if (path === '/api/tempo/scheduler/tick' && method === 'POST') {
        const scheduler = fallbackScheduler || service.scheduler()
        return reply(res, 200, await scheduler.tick())
      }

      if (path === '/api/tempo/documents') {
        if (method === 'GET') return reply(res, 200, {documents: store.documents.list(intParam(url.searchParams.get('limit'), 100, 1, 500))})
        if (method === 'POST') {
          const input = await readJsonBody(req)
          if (typeof input.name !== 'string' || typeof input.contentBase64 !== 'string') fail(400, '需要 name 和 contentBase64')
          const data = new Uint8Array(Buffer.from(input.contentBase64, 'base64'))
          const document = await store.documents.add({name: input.name, data, mimeType: typeof input.mimeType === 'string' ? input.mimeType : undefined})
          return reply(res, 201, {document, indexing: true})
        }
      }
      const documentMatch = path.match(/^\/api\/tempo\/documents\/([^/]+)$/)
      if (documentMatch) {
        const id = idPart(documentMatch[1])
        if (method === 'GET') {
          const content = store.documents.content(id)
          return reply(res, 200, {document: content.record, text: content.text})
        }
        if (method === 'DELETE') return reply(res, 200, store.documents.remove(id))
      }

      if (path === '/api/tempo/voice/transcribe' && method === 'POST') {
        if (!providers.stt.available) fail(503, `语音识别不可用：${providers.stt.reason || '未配置'}`)
        const input = await readJsonBody(req)
        if (typeof input.audioBase64 !== 'string' || !input.audioBase64) fail(400, '缺少 audioBase64')
        const audio = new Uint8Array(Buffer.from(input.audioBase64, 'base64'))
        if (audio.byteLength > 8 * 1024 * 1024) fail(413, '单段录音不能超过 8 MB')
        const text = await providers.stt.transcribe(audio, {mimeType: typeof input.mimeType === 'string' ? input.mimeType : undefined})
        return reply(res, 200, {text, provider: providers.stt.id})
      }
      if (path === '/api/tempo/voice/speech' && method === 'POST') {
        if (!providers.tts.available) fail(503, `语音合成不可用：${providers.tts.reason || '未配置'}`)
        const input = await readJsonBody(req)
        if (typeof input.text !== 'string') fail(400, '缺少 text')
        const result = await providers.tts.synthesize(input.text, {voice: typeof input.voice === 'string' ? input.voice : undefined})
        return reply(res, 200, {audioBase64: Buffer.from(result.audio).toString('base64'), mimeType: result.mimeType, provider: providers.tts.id})
      }

      return reply(res, 404, {error: '未找到 Tempo 接口'})
    } catch (error: any) {
      const result = errorResult(error)
      return reply(res, result.status, {error: result.error, ...(result.conflicts ? {conflicts: result.conflicts} : {}), ...(result.suggestions ? {suggestions: result.suggestions} : {}), ...(result.current ? {current: result.current} : {})})
    } finally {
      if (method !== 'GET' && method !== 'HEAD') options.workspace?.schedule?.()
    }
  }

  function reply(res: ServerResponse, status: number, body: unknown) {
    if (!res.headersSent) json(res, status, body)
    return true
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
      if (!path.startsWith('/api/tempo/')) return false
      return route(req, res, path, url)
    }
  }
}
