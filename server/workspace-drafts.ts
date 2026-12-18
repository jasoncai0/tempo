import {createHash} from 'node:crypto'
import {mkdir, readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import {WORKSPACE_DRAFT_DIR, type WorkspaceFiles} from './workspace-files.ts'

const MANIFEST = '.tempo-workspace-manifest.json'
const MAX_RECORDS = 500

const ENGINE_STATUS: Record<string, string> = {
  queued: '排队中',
  working: '正在整理资料',
  draft: '草稿就绪',
  awaiting_approval: '等待确认发送',
  awaiting_clarification: '等待澄清',
  submitting: '正在提交',
  verifying: '正在核实回执',
  sent: '已发送',
  failed: '失败',
  cancelled: '已取消'
}
const TASK_STATUS: Record<string, string> = {open: '待办', done: '已完成', cancelled: '已取消'}
const REMINDER_STATUS: Record<string, string> = {pending: '待发送', sent: '已发送', failed: '发送失败', cancelled: '已取消'}
const timeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
})

type EngineRecord = {id: string; [key: string]: any}
type TempoTaskLike = {
  id: string
  kind?: string
  title?: string
  description?: string
  status?: string
  priority?: number
  dueAt?: string | null
  createdAt?: string
  updatedAt?: string
  calendar?: {startAt?: string; endAt?: string; timeZone?: string; location?: string; allDay?: boolean}
  reminders?: {remindAt?: string; channel?: string; status?: string; message?: string}[]
}
type TempoLike = {tasks: {list(filter?: {limit?: number}): TempoTaskLike[]}}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
function shortId(value: string) {
  return digest(value).slice(0, 10)
}
function safeName(value: unknown, fallback: string) {
  const cleaned = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
    .replace(/[. ]+$/g, '')
  return cleaned || fallback
}
function fileName(prefix: string, title: unknown, id: string) {
  return `${WORKSPACE_DRAFT_DIR}/${prefix}-${safeName(title, '未命名')}-${shortId(id)}.md`
}
function formatTime(value: unknown) {
  if (!value) return '未设置'
  const date = new Date(String(value))
  return Number.isFinite(date.getTime()) ? timeFormat.format(date) : String(value)
}
function engineTaskFile(task: EngineRecord) {
  const body = String(task.body ?? '').trim()
  return [
    `# 邮件草稿：${task.subject || '未命名'}`,
    '',
    `- 状态：${ENGINE_STATUS[task.status] || task.status || '未知'}`,
    `- 收件人：${task.recipient || '未填写'}`,
    `- 收件邮箱：${task.recipientEmail || '未填写'}`,
    `- 最后更新：${formatTime(task.updatedAt || task.createdAt)}`,
    `- 草稿编号：${task.id}`,
    '',
    '## 正文',
    '',
    body || '（正文尚未生成）',
    ''
  ].join('\n')
}
function engineCalendarFile(event: EngineRecord) {
  return [
    `# 日程：${event.title || '未命名'}`,
    '',
    `- 开始：${formatTime(event.startAt)}`,
    `- 结束：${formatTime(event.endAt)}`,
    `- 时区：${event.timeZone || 'Asia/Shanghai'}`,
    ...(event.description ? [`- 内容：${event.description}`] : []),
    `- 创建时间：${formatTime(event.createdAt)}`,
    `- 记录编号：${event.id}`,
    ''
  ].join('\n')
}
function reminderSection(reminders: TempoTaskLike['reminders']) {
  if (!reminders?.length) return []
  return [
    '',
    '## 提醒',
    '',
    ...reminders.map(reminder =>
      `- ${formatTime(reminder.remindAt)} · ${REMINDER_STATUS[reminder.status || ''] || reminder.status || '未知'} · ${reminder.message || '提醒'}`
    ),
    ''
  ]
}
function tempoTaskFile(task: TempoTaskLike) {
  const reminders = reminderSection(task.reminders)
  if (task.kind === 'calendar_event' && task.calendar) {
    return [
      `# 日程：${task.title || '未命名'}`,
      '',
      `- 开始：${formatTime(task.calendar.startAt)}`,
      `- 结束：${formatTime(task.calendar.endAt)}`,
      `- 时区：${task.calendar.timeZone || 'Asia/Shanghai'}`,
      `- 地点：${task.calendar.location || '未填写'}`,
      `- 全天：${task.calendar.allDay ? '是' : '否'}`,
      `- 状态：${TASK_STATUS[task.status || ''] || task.status || '未知'}`,
      `- 最后更新：${formatTime(task.updatedAt || task.createdAt)}`,
      `- 任务编号：${task.id}`,
      '',
      '## 描述',
      '',
      String(task.description ?? '').trim() || '（暂无描述）',
      ...reminders
    ].join('\n')
  }
  return [
    `# 任务：${task.title || '未命名'}`,
    '',
    `- 状态：${TASK_STATUS[task.status || ''] || task.status || '未知'}`,
    `- 优先级：${task.priority ?? 3}`,
    `- 截止：${formatTime(task.dueAt)}`,
    `- 最后更新：${formatTime(task.updatedAt || task.createdAt)}`,
    `- 任务编号：${task.id}`,
    '',
    '## 描述',
    '',
    String(task.description ?? '').trim() || '（暂无描述）',
    ...reminders
  ].join('\n')
}

export function createWorkspaceDrafts({files, db, tempo}: {
  files: WorkspaceFiles
  db: DatabaseSync
  tempo: TempoLike
}) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let tail: Promise<void> = Promise.resolve()
  let stopped = false
  const manifestPath = join(files.root, WORKSPACE_DRAFT_DIR, MANIFEST)

  function records(kind: string): EngineRecord[] {
    try {
      return (db.prepare('SELECT data FROM viki_records WHERE kind=?').all(kind) as {data: string}[])
        .map(row => {
          try { return JSON.parse(row.data) as EngineRecord } catch { return null }
        })
        .filter((row): row is EngineRecord => Boolean(row && typeof row.id === 'string'))
        .slice(0, MAX_RECORDS)
    } catch {
      return []
    }
  }
  async function manifest() {
    try {
      const value = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, {path?: unknown; hash?: unknown}>
      const entries: Record<string, {path: string; hash: string}> = {}
      for (const [key, entry] of Object.entries(value)) {
        if (entry && typeof entry.path === 'string' && typeof entry.hash === 'string' && managedPath(entry.path)) {
          entries[key] = {path: entry.path, hash: entry.hash}
        }
      }
      return entries
    } catch {
      return {} as Record<string, {path: string; hash: string}>
    }
  }
  function managedPath(path: string) {
    return path.startsWith(WORKSPACE_DRAFT_DIR + '/') && !path.split('/').some(part => part === '..' || part.startsWith('.'))
  }
  async function saveManifest(entries: Record<string, {path: string; hash: string}>, previous: string) {
    const sorted: Record<string, {path: string; hash: string}> = {}
    for (const key of Object.keys(entries).sort()) sorted[key] = entries[key]
    const text = JSON.stringify(sorted, null, 2) + '\n'
    if (text === previous) return
    await mkdir(join(files.root, WORKSPACE_DRAFT_DIR), {recursive: true, mode: 0o700})
    await writeFile(manifestPath, text, 'utf8')
  }
  async function syncNow() {
    await files.ensure()
    const desired = new Map<string, {path: string; content: string}>()
    for (const task of records('task')) {
      if (!task.id) continue
      desired.set('email:' + task.id, {
        path: fileName('邮件', task.subject, task.id),
        content: engineTaskFile(task)
      })
    }
    for (const event of records('calendarEvent')) {
      if (!event.id) continue
      desired.set('engine-calendar:' + event.id, {
        path: fileName('日程', event.title, event.id),
        content: engineCalendarFile(event)
      })
    }
    let tempoTasks: TempoTaskLike[] = []
    try { tempoTasks = (tempo.tasks.list({limit: MAX_RECORDS}) || []).slice(0, MAX_RECORDS) } catch { tempoTasks = [] }
    for (const task of tempoTasks) {
      if (!task.id) continue
      desired.set('tempo:' + task.id, {
        path: fileName(task.kind === 'calendar_event' ? '日程' : '任务', task.title, task.id),
        content: tempoTaskFile(task)
      })
    }
    const previousText = await readFile(manifestPath, 'utf8').catch(() => '')
    const previous = await manifest()
    const desiredPaths = new Set([...desired.values()].map(value => value.path))
    const next: Record<string, {path: string; hash: string}> = {}
    for (const [key, entry] of desired) {
      const hash = digest(entry.content)
      const old = previous[key]
      if (old && old.path !== entry.path && managedPath(old.path) && !desiredPaths.has(old.path)) {
        await files.remove(old.path).catch(() => {})
      }
      if (old && old.path === entry.path && old.hash === hash && await files.exists(entry.path)) {
        next[key] = old
        continue
      }
      await files.writeText(entry.path, entry.content)
      next[key] = {path: entry.path, hash}
    }
    for (const [key, old] of Object.entries(previous)) {
      if (!desired.has(key) && managedPath(old.path)) await files.remove(old.path).catch(() => {})
    }
    await saveManifest(next, previousText)
  }
  function sync() {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    const next = tail.then(syncNow, syncNow)
    tail = next.catch(() => {})
    return next
  }
  function schedule(delay = 300) {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void sync().catch(error => console.error('时伴草稿同步失败：' + error.message))
    }, delay)
  }
  async function stop() {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    await tail.catch(() => {})
  }
  return {sync, schedule, stop}
}

export type WorkspaceDrafts = ReturnType<typeof createWorkspaceDrafts>
