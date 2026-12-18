import type {DatabaseSync} from 'node:sqlite'
import {createHash, randomUUID} from 'node:crypto'
import {openVectorStore, type VectorSourceType, type VectorStore} from './vector-store.ts'
import {DOCUMENT_MAX_BYTES, documentFormat, documentMime, extractDocumentText} from './document-text.ts'
import type {CalendarGuardEvent} from './calendar.ts'

export const TASK_KINDS = ['general', 'calendar_event'] as const
export type TaskKind = typeof TASK_KINDS[number]
export const TASK_STATUSES = ['open', 'done', 'cancelled'] as const
export type TaskStatus = typeof TASK_STATUSES[number]

export type CalendarFields = {
  startAt: string
  endAt: string
  timeZone: string
  location: string
  allDay: boolean
}
export type TaskReminder = {
  id: string
  taskId: string
  remindAt: string
  channel: string
  status: string
  message: string
  attempts: number
  sentAt: string | null
  lastError: string | null
}
export type Task = {
  id: string
  kind: TaskKind
  title: string
  description: string
  status: TaskStatus
  priority: number
  dueAt: string | null
  revision: number
  createdAt: string
  updatedAt: string
  calendar?: CalendarFields
  reminders: TaskReminder[]
}
export type DocumentRecord = {
  id: string
  name: string
  format: string
  mimeType: string
  sizeBytes: number
  sha256: string
  chunkCount: number
  createdAt: string
  updatedAt: string
}
export type ReminderWithTask = TaskReminder & {task: Task}
export type CalendarEventReminder = {
  id: string
  eventId: string
  title: string
  startAt: string
  endAt: string
  remindAt: string
  status: string
  message: string
  attempts: number
  sentAt: string | null
  lastError: string | null
}
export type CalendarEventInput = {
  id: string
  title: string
  description?: string
  startAt: string
  endAt: string
}
export type Notification = {
  id: string
  reminderId: string | null
  taskId: string | null
  title: string
  body: string
  createdAt: string
  readAt: string | null
}

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), {status})
}
function iso(value: unknown, field: string, status = 400) {
  if (typeof value !== 'string' || !value.trim()) fail(`${field}不能为空`, status)
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) fail(`${field}不是有效时间`, status)
  return new Date(parsed).toISOString()
}
function optionalIso(value: unknown, field: string) {
  if (value === undefined || value === null || value === '') return null
  return iso(value, field)
}
function text(value: unknown, max: number, field: string, required = false) {
  if (value === undefined || value === null) {
    if (required) fail(`${field}不能为空`)
    return ''
  }
  if (typeof value !== 'string') fail(`${field}必须是文本`)
  const trimmed = value.trim()
  if (required && !trimmed) fail(`${field}不能为空`)
  if (trimmed.length > max) fail(`${field}不能超过 ${max} 个字符`)
  return trimmed
}
function priorityValue(value: unknown) {
  if (value === undefined || value === null) return 3
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0 || n > 5) fail('优先级必须是 0 到 5 的整数')
  return n
}
function statusValue(value: unknown) {
  if (value === undefined || value === null || value === '') return 'open'
  if (!TASK_STATUSES.includes(value as TaskStatus)) fail('任务状态无效')
  return value as TaskStatus
}
function kindValue(value: unknown) {
  if (!TASK_KINDS.includes(value as TaskKind)) fail('这种任务类型尚未注册')
  return value as TaskKind
}
function reminderRow(row: any): TaskReminder {
  return {
    id: row.id, taskId: row.task_id, remindAt: row.remind_at, channel: row.channel,
    status: row.status, message: row.message, attempts: Number(row.attempts),
    sentAt: row.sent_at ?? null, lastError: row.last_error ?? null
  }
}
function taskBase(row: any): Task {
  return {
    id: row.id, kind: row.kind, title: row.title, description: row.description,
    status: row.status, priority: Number(row.priority), dueAt: row.due_at ?? null,
    revision: Number(row.revision), createdAt: row.created_at, updatedAt: row.updated_at, reminders: []
  }
}
function calendarFields(row: any): CalendarFields {
  return {
    startAt: row.start_at, endAt: row.end_at, timeZone: row.time_zone,
    location: row.location ?? '', allDay: Boolean(row.all_day)
  }
}
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, ch => '\\' + ch)
}
function sha256(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex')
}
function localDayStart(ms: number) {
  const date = new Date(ms + 8 * 3600000)
  const y = date.getUTCFullYear()
  const m = date.getUTCMonth()
  const d = date.getUTCDate()
  return Date.parse(`${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}T00:00:00+08:00`)
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  priority INTEGER NOT NULL DEFAULT 3,
  due_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_kind_status ON tasks(kind, status, deleted_at, updated_at);
CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due_at);
CREATE TABLE IF NOT EXISTS task_calendar_events (
  task_id TEXT PRIMARY KEY,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  location TEXT NOT NULL DEFAULT '',
  all_day INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS task_calendar_range ON task_calendar_events(start_at, end_at);
CREATE TABLE IF NOT EXISTS task_reminders (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  remind_at TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'in-app',
  status TEXT NOT NULL DEFAULT 'pending',
  message TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS task_reminders_due ON task_reminders(status, remind_at);
CREATE INDEX IF NOT EXISTS task_reminders_task ON task_reminders(task_id);
CREATE TABLE IF NOT EXISTS calendar_event_reminders (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  remind_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  message TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calendar_event_reminders_due ON calendar_event_reminders(status, remind_at);
CREATE TABLE IF NOT EXISTS task_notifications (
  id TEXT PRIMARY KEY,
  reminder_id TEXT,
  task_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS task_notifications_recent ON task_notifications(created_at);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  format TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  text_content TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS documents_recent ON documents(deleted_at, updated_at);
CREATE TABLE IF NOT EXISTS index_jobs (
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_type, source_id)
);
CREATE INDEX IF NOT EXISTS index_jobs_pending ON index_jobs(status, available_at);
CREATE TABLE IF NOT EXISTS tempo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`

export function openTempoStore(db: DatabaseSync, options: {now?: () => number; vectorDimension?: number} = {}) {
  const now = options.now ?? Date.now
  const stamp = () => new Date(now()).toISOString()
  db.exec(SCHEMA)
  const vector: VectorStore = openVectorStore(db, options.vectorDimension ?? 1024)
  db.exec('PRAGMA foreign_keys=ON')

  let txDepth = 0
  function tx<T>(fn: () => T): T {
    if (txDepth) return fn()
    db.exec('BEGIN IMMEDIATE')
    txDepth++
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    } finally {
      txDepth--
    }
  }

  const taskById = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL')
  const calendarByTask = db.prepare('SELECT * FROM task_calendar_events WHERE task_id=?')
  const remindersByTask = db.prepare('SELECT * FROM task_reminders WHERE task_id=? ORDER BY remind_at, id')
  const insertTask = db.prepare(`INSERT INTO tasks(id,kind,title,description,status,priority,due_at,revision,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  const insertCalendar = db.prepare(`INSERT INTO task_calendar_events(task_id,start_at,end_at,time_zone,location,all_day)
    VALUES(?,?,?,?,?,?)`)
  const insertReminder = db.prepare(`INSERT INTO task_reminders(id,task_id,remind_at,channel,status,message,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?)`)
  const enqueue = db.prepare(`INSERT INTO index_jobs(source_type,source_id,status,attempts,available_at,created_at,updated_at)
    VALUES(?,?,'pending',0,?,?,?) ON CONFLICT(source_type,source_id) DO UPDATE SET
    status='pending', attempts=0, available_at=excluded.available_at, error=NULL, updated_at=excluded.updated_at`)

  function queue(sourceType: VectorSourceType, sourceId: string) {
    const time = stamp()
    enqueue.run(sourceType, sourceId, time, time, time)
  }

  function hydrateOne(row: any): Task {
    const task = taskBase(row)
    if (task.kind === 'calendar_event') {
      const cal = calendarByTask.get(task.id) as any
      if (cal) task.calendar = calendarFields(cal)
    }
    task.reminders = (remindersByTask.all(task.id) as any[]).map(reminderRow)
    return task
  }

  function hydrateMany(rows: any[]): Task[] {
    if (!rows.length) return []
    const tasks = rows.map(taskBase)
    const ids = tasks.map(task => task.id)
    const calMap = new Map<string, any>()
    const reminderMap = new Map<string, TaskReminder[]>()
    for (const chunk of chunks(ids, 400)) {
      const marks = chunk.map(() => '?').join(',')
      for (const row of db.prepare(`SELECT * FROM task_calendar_events WHERE task_id IN (${marks})`).all(...chunk) as any[]) {
        calMap.set(row.task_id, row)
      }
      for (const row of db.prepare(`SELECT * FROM task_reminders WHERE task_id IN (${marks}) ORDER BY remind_at, id`).all(...chunk) as any[]) {
        const list = reminderMap.get(row.task_id) ?? []
        list.push(reminderRow(row))
        reminderMap.set(row.task_id, list)
      }
    }
    for (const task of tasks) {
      const cal = calMap.get(task.id)
      if (cal) task.calendar = calendarFields(cal)
      task.reminders = reminderMap.get(task.id) ?? []
    }
    return tasks
  }

  function engineCalendarEvents(startAt?: string, endAt?: string): CalendarGuardEvent[] {
    const table = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='viki_records'").get() as any
    if (!table) return []
    const lower = startAt ? Date.parse(startAt) : -Infinity
    const upper = endAt ? Date.parse(endAt) : Infinity
    const rows = db.prepare("SELECT id,data FROM viki_records WHERE kind='calendarEvent'").all() as any[]
    const events: CalendarGuardEvent[] = []
    for (const row of rows) {
      try {
        const value = JSON.parse(row.data as string)
        const start = Date.parse(value.startAt), end = Date.parse(value.endAt)
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= upper || end <= lower) continue
        events.push({id: value.id ?? row.id, title: value.title ?? '', description: value.description ?? '', startAt: value.startAt, endAt: value.endAt})
      } catch {}
    }
    return events
  }

  function validateCalendar(input: any, current?: CalendarFields) {
    const startAt = iso(input.startAt ?? current?.startAt, '开始时间')
    const endAt = iso(input.endAt ?? current?.endAt, '结束时间')
    if (Date.parse(startAt) >= Date.parse(endAt)) fail('开始时间必须早于结束时间')
    const span = Date.parse(endAt) - Date.parse(startAt)
    if (span > 366 * 86400000) fail('单个日程不能超过一年')
    if (input.startAt !== undefined && Date.parse(startAt) < now()) fail('开始时间已经过去，请选择未来的时间')
    const timeZone = text(input.timeZone ?? current?.timeZone ?? 'Asia/Shanghai', 64, '时区', true)
    const location = text(input.location ?? current?.location ?? '', 300, '地点')
    const allDay = input.allDay === undefined ? Boolean(current?.allDay) : input.allDay === true
    return {startAt, endAt, timeZone, location, allDay}
  }

  function conflictRows(startAt: string, endAt: string, excludeId?: string) {
    const rows = db.prepare(`SELECT t.*, c.start_at, c.end_at, c.time_zone, c.location, c.all_day
      FROM tasks t JOIN task_calendar_events c ON c.task_id=t.id
      WHERE t.kind='calendar_event' AND t.deleted_at IS NULL AND t.status!='cancelled'
      AND c.start_at < ? AND c.end_at > ? AND (? IS NULL OR t.id != ?)
      ORDER BY c.start_at LIMIT 20`).all(endAt, startAt, excludeId ?? null, excludeId ?? null) as any[]
    const tempo = hydrateMany(rows).map(task=>task.calendar ? {id:task.id,title:task.title,description:task.description,startAt:task.calendar.startAt,endAt:task.calendar.endAt,source:'tempo'} : null).filter(Boolean)
    const engine = engineCalendarEvents(startAt, endAt).filter(event=>event.id !== excludeId).map(event=>({...event, source:'engine'}))
    return [...tempo, ...engine].sort((a:any,b:any)=>a.startAt.localeCompare(b.startAt)).slice(0,20)
  }

  const normalizeTitle = (title: string) => String(title || '').trim().replace(/\s+/g, ' ').toLowerCase()

  function duplicateRow(startAt: string, endAt: string, title: string, excludeId?: string) {
    const clean = normalizeTitle(title)
    return conflictRows(startAt, endAt, excludeId).find((event: any) =>
      normalizeTitle(event.title) === clean && Date.parse(event.startAt) === Date.parse(startAt) && Date.parse(event.endAt) === Date.parse(endAt))
  }

  function freeSlots(startMs: number, endMs: number, durationMinutes: number, workStart: number, workEnd: number, expand = false) {
    if (endMs <= startMs) fail('可用时段查询的结束时间必须晚于开始时间')
    if (endMs - startMs > 31 * 86400000) fail('可用时段查询不能超过 31 天')
    const duration = durationMinutes * 60000
    const slots: Array<{startAt: string; endAt: string}> = []
    const events: any[] = db.prepare(`SELECT c.start_at, c.end_at FROM tasks t JOIN task_calendar_events c ON c.task_id=t.id
      WHERE t.kind='calendar_event' AND t.deleted_at IS NULL AND t.status!='cancelled'
      AND c.start_at < ? AND c.end_at > ? ORDER BY c.start_at`).all(new Date(endMs).toISOString(), new Date(startMs).toISOString()) as any[]
    events.push(...engineCalendarEvents().map(event=>({start_at:event.startAt,end_at:event.endAt})))
    events.sort((a,b)=>a.start_at.localeCompare(b.start_at))
    let day = localDayStart(startMs)
    while (day < endMs && slots.length < 20) {
      const dayStart = Math.max(day + workStart * 3600000, startMs)
      const dayEnd = Math.min(day + workEnd * 3600000, endMs)
      if (dayEnd > dayStart) {
        let cursor = dayStart
        const pushGap = (from: number, to: number) => {
          if (to - from < duration) return
          if (expand) {
            for (let start = from; start + duration <= to && slots.length < 20; start += duration) {
              slots.push({startAt: new Date(start).toISOString(), endAt: new Date(start + duration).toISOString()})
            }
          } else {
            slots.push({startAt: new Date(from).toISOString(), endAt: new Date(from + duration).toISOString()})
          }
        }
        for (const event of events) {
          const eventStart = Date.parse(event.start_at)
          const eventEnd = Date.parse(event.end_at)
          if (eventEnd <= dayStart || eventStart >= dayEnd) continue
          if (eventStart > cursor) pushGap(cursor, eventStart)
          cursor = Math.max(cursor, eventEnd)
          if (cursor >= dayEnd) break
        }
        if (dayEnd > cursor) pushGap(cursor, dayEnd)
      }
      day += 86400000
    }
    return slots.slice(0, 20)
  }

  function createTask(input: any, {allowConflict = false}: {allowConflict?: boolean} = {}) {
    const kind = kindValue(input.kind ?? 'general')
    const title = text(input.title, 160, '任务标题', true)
    const description = text(input.description ?? '', 10000, '任务描述')
    const status = statusValue(input.status)
    const priority = priorityValue(input.priority)
    const dueAt = optionalIso(input.dueAt, '截止时间')
    let calendar: CalendarFields | undefined
    if (kind === 'calendar_event') {
      if (!input.startAt || !input.endAt) fail('日程需要开始时间和结束时间')
      calendar = validateCalendar(input)
    }
    const reminders = Array.isArray(input.reminders) ? input.reminders : []
    if (reminders.length > 20) fail('一个任务最多 20 条提醒')
    const reminderTimes = reminders.map((item: any, index: number) => ({
      remindAt: iso(item?.remindAt, `第 ${index + 1} 条提醒时间`),
      channel: text(item?.channel ?? 'in-app', 40, '提醒渠道', true),
      message: text(item?.message ?? '', 500, '提醒内容')
    }))
    return tx(() => {
      if (calendar) {
        const conflicts = conflictRows(calendar.startAt, calendar.endAt)
        const duplicate = duplicateRow(calendar.startAt, calendar.endAt, title)
        if (duplicate) throw Object.assign(new Error('已有相同日程，未重复添加'), {status: 409, conflicts: [duplicate], duplicate: true})
        if (!allowConflict && conflicts.length) {
          const suggestions = freeSlots(Date.parse(calendar.startAt) - 86400000, Date.parse(calendar.endAt) + 86400000, Math.max(15, Math.round((Date.parse(calendar.endAt) - Date.parse(calendar.startAt)) / 60000)), 8, 22)
          throw Object.assign(new Error('这个时间与已有日程冲突'), {status: 409, conflicts, suggestions})
        }
      }
      const time = stamp()
      const id = 'task-' + randomUUID()
      insertTask.run(id, kind, title, description, status, priority, dueAt, 1, time, time)
      if (calendar) insertCalendar.run(id, calendar.startAt, calendar.endAt, calendar.timeZone, calendar.location, calendar.allDay ? 1 : 0)
      for (const item of reminderTimes) {
        insertReminder.run('rem-' + randomUUID(), id, item.remindAt, item.channel, 'pending', item.message || title, time, time)
      }
      queue('task', id)
      return hydrateOne(taskById.get(id))
    })
  }

  function updateTask(id: string, input: any, expectedRevision: number, {allowConflict = false}: {allowConflict?: boolean} = {}) {
    const row = taskById.get(id) as any
    if (!row) fail('任务不存在或已删除', 404)
    if (Number(row.revision) !== Number(expectedRevision)) {
      throw Object.assign(new Error('任务已被修改，请刷新后再试'), {status: 409, current: hydrateOne(row)})
    }
    const kind = row.kind as TaskKind
    let calendar: CalendarFields | undefined
    const currentCalendar = (calendarByTask.get(id) as any)
    if (kind === 'calendar_event' && (input.startAt !== undefined || input.endAt !== undefined || input.timeZone !== undefined || input.location !== undefined || input.allDay !== undefined)) {
      calendar = validateCalendar(input, calendarFields(currentCalendar))
    } else if (input.startAt !== undefined || input.endAt !== undefined) {
      if (kind !== 'calendar_event') fail('只有日程任务才有开始和结束时间')
    }
    const title = input.title === undefined ? row.title : text(input.title, 160, '任务标题', true)
    return tx(() => {
      if (calendar) {
        const conflicts = conflictRows(calendar.startAt, calendar.endAt, id)
        const duplicate = duplicateRow(calendar.startAt, calendar.endAt, title, id)
        if (duplicate) throw Object.assign(new Error('已有相同日程，未重复添加'), {status: 409, conflicts: [duplicate], duplicate: true})
        if (!allowConflict && conflicts.length) {
          const suggestions = freeSlots(Date.parse(calendar.startAt) - 86400000, Date.parse(calendar.endAt) + 86400000, Math.max(15, Math.round((Date.parse(calendar.endAt) - Date.parse(calendar.startAt)) / 60000)), 8, 22)
          throw Object.assign(new Error('这个时间与已有日程冲突'), {status: 409, conflicts, suggestions})
        }
      }
      const description = input.description === undefined ? row.description : text(input.description, 10000, '任务描述')
      const status = input.status === undefined ? row.status : statusValue(input.status)
      const priority = input.priority === undefined ? Number(row.priority) : priorityValue(input.priority)
      const dueAt = input.dueAt === undefined ? row.due_at : optionalIso(input.dueAt, '截止时间')
      const time = stamp()
      const result = db.prepare(`UPDATE tasks SET title=?,description=?,status=?,priority=?,due_at=?,revision=revision+1,updated_at=?
        WHERE id=? AND revision=?`).run(title, description, status, priority, dueAt, time, id, expectedRevision)
      if (Number(result.changes) !== 1) throw Object.assign(new Error('任务已被修改，请刷新后再试'), {status: 409, current: hydrateOne(taskById.get(id))})
      if (calendar) {
        db.prepare(`UPDATE task_calendar_events SET start_at=?,end_at=?,time_zone=?,location=?,all_day=? WHERE task_id=?`)
          .run(calendar.startAt, calendar.endAt, calendar.timeZone, calendar.location, calendar.allDay ? 1 : 0, id)
      }
      if (status === 'cancelled') db.prepare("UPDATE task_reminders SET status='cancelled', updated_at=? WHERE task_id=? AND status IN ('pending','sending')").run(time, id)
      queue('task', id)
      return hydrateOne(taskById.get(id))
    })
  }

  function completeTask(id: string, expectedRevision: number) {
    const row = taskById.get(id) as any
    if (!row) fail('任务不存在或已删除', 404)
    return updateTask(id, {status: 'done'}, expectedRevision)
  }

  function deleteTask(id: string, expectedRevision: number) {
    const row = taskById.get(id) as any
    if (!row) fail('任务不存在或已删除', 404)
    if (Number(row.revision) !== Number(expectedRevision)) {
      throw Object.assign(new Error('任务已被修改，请刷新后再试'), {status: 409, current: hydrateOne(row)})
    }
    return tx(() => {
      const time = stamp()
      db.prepare('UPDATE tasks SET deleted_at=?, revision=revision+1, updated_at=? WHERE id=?').run(time, time, id)
      db.prepare("UPDATE task_reminders SET status='cancelled', updated_at=? WHERE task_id=? AND status IN ('pending','sending')").run(time, id)
      queue('task', id)
      return {ok: true, id}
    })
  }

  function listTasks(filter: {kind?: string; status?: string; limit?: number; q?: string} = {}) {
    const where = ['deleted_at IS NULL']
    const args: any[] = []
    if (filter.kind) { kindValue(filter.kind); where.push('kind=?'); args.push(filter.kind) }
    if (filter.status) { statusValue(filter.status); where.push('status=?'); args.push(filter.status) }
    if (filter.q?.trim()) {
      const query = `%${escapeLike(filter.q.trim())}%`
      where.push("(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')")
      args.push(query, query)
    }
    const limit = Math.max(1, Math.min(500, Number(filter.limit) || 100))
    const rows = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...args, limit) as any[]
    return hydrateMany(rows)
  }

  function listCalendar(filter: {from?: string; to?: string; limit?: number}) {
    const start = filter.from ? iso(filter.from, '开始时间') : new Date(now() - 86400000).toISOString()
    const end = filter.to ? iso(filter.to, '结束时间') : new Date(now() + 31 * 86400000).toISOString()
    const limit = Math.max(1, Math.min(500, Number(filter.limit) || 100))
    const rows = db.prepare(`SELECT t.*, c.start_at, c.end_at, c.time_zone, c.location, c.all_day
      FROM tasks t JOIN task_calendar_events c ON c.task_id=t.id
      WHERE t.kind='calendar_event' AND t.deleted_at IS NULL AND t.status!='cancelled'
      AND c.start_at < ? AND c.end_at > ? ORDER BY c.start_at LIMIT ?`).all(end, start, limit) as any[]
    return hydrateMany(rows)
  }

  function getTask(id: string) {
    const row = taskById.get(id) as any
    if (!row) fail('任务不存在或已删除', 404)
    return hydrateOne(row)
  }

  function createReminder(taskId: string, input: any) {
    const task = taskById.get(taskId) as any
    if (!task) fail('任务不存在或已删除', 404)
    const remindAt = iso(input.remindAt, '提醒时间')
    const channel = text(input.channel ?? 'in-app', 40, '提醒渠道', true)
    const message = text(input.message ?? task.title, 500, '提醒内容', true)
    const id = 'rem-' + randomUUID()
    const time = stamp()
    insertReminder.run(id, taskId, remindAt, channel, 'pending', message, time, time)
    return reminderRow(db.prepare('SELECT * FROM task_reminders WHERE id=?').get(id))
  }

  function listReminders(taskId?: string) {
    const rows = taskId
      ? db.prepare('SELECT * FROM task_reminders WHERE task_id=? ORDER BY remind_at, id').all(taskId)
      : db.prepare('SELECT * FROM task_reminders ORDER BY remind_at, id LIMIT 500').all()
    return (rows as any[]).map(reminderRow)
  }

  function dueReminders(at = new Date(now()).toISOString(), limit = 50) {
    const rows = db.prepare(`SELECT r.*, t.id AS t_id FROM task_reminders r JOIN tasks t ON t.id=r.task_id
      WHERE r.status='pending' AND r.remind_at <= ? AND t.deleted_at IS NULL
      ORDER BY r.remind_at LIMIT ?`).all(at, limit) as any[]
    return rows.map(row => ({...reminderRow(row), task: hydrateOne(taskById.get(row.task_id))}))
  }

  function claimDueReminders(at = new Date(now()).toISOString(), limit = 50) {
    return tx(() => {
      const stale = new Date(now() - 60000).toISOString()
      db.prepare("UPDATE task_reminders SET status='pending', updated_at=? WHERE status='sending' AND updated_at < ?").run(stamp(), stale)
      const due = dueReminders(at, limit)
      for (const item of due) {
        const result = db.prepare("UPDATE task_reminders SET status='sending', updated_at=? WHERE id=? AND status='pending'").run(stamp(), item.id)
        if (Number(result.changes) !== 1) item.status = 'sending'
      }
      return due.filter(item => db.prepare('SELECT status FROM task_reminders WHERE id=?').get(item.id)?.status === 'sending')
    })
  }

  function finishReminder(id: string, {sent, error}: {sent: boolean; error?: string}) {
    return tx(() => {
      const row = db.prepare('SELECT * FROM task_reminders WHERE id=?').get(id) as any
      if (!row) return
      const time = stamp()
      if (sent) {
        db.prepare("UPDATE task_reminders SET status='sent', sent_at=?, attempts=attempts+1, last_error=NULL, updated_at=? WHERE id=?").run(time, time, id)
        db.prepare('INSERT INTO task_notifications(id,reminder_id,task_id,title,body,created_at) VALUES(?,?,?,?,?,?)')
          .run('note-' + randomUUID(), id, row.task_id, '时伴提醒', row.message, time)
      } else {
        const attempts = Number(row.attempts) + 1
        const status = attempts >= 3 ? 'failed' : 'pending'
        db.prepare('UPDATE task_reminders SET status=?, attempts=?, last_error=?, updated_at=? WHERE id=?')
          .run(status, attempts, (error || '提醒发送失败').slice(0, 500), time, id)
      }
    })
  }

  const calendarReminderRow = (row: any): CalendarEventReminder => ({
    id: row.id,
    eventId: row.event_id,
    title: row.title,
    startAt: row.start_at,
    endAt: row.end_at,
    remindAt: row.remind_at,
    status: row.status,
    message: row.message,
    attempts: Number(row.attempts),
    sentAt: row.sent_at ?? null,
    lastError: row.last_error ?? null
  })

  function syncCalendarReminders(events: CalendarEventInput[]) {
    return tx(() => {
      const current = now()
      const time = stamp()
      const known = new Set(
        (db.prepare('SELECT event_id FROM calendar_event_reminders').all() as any[]).map(row => String(row.event_id))
      )
      const insert = db.prepare(`INSERT OR IGNORE INTO calendar_event_reminders
        (id,event_id,title,start_at,end_at,remind_at,status,message,attempts,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      const startFormat = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      })
      let created = 0
      for (const event of events) {
        if (!event?.id || known.has(event.id)) continue
        const startMs = Date.parse(event.startAt)
        const endMs = Date.parse(event.endAt)
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= current) continue
        const title = String(event.title || '未命名日程').slice(0, 200)
        const description = String(event.description || '').trim().slice(0, 1000)
        const message = startMs <= current
          ? `《${title}》正在进行，开始于 ${startFormat.format(startMs)}。${description ? `内容：${description}。` : ''}`
          : `《${title}》将于 ${startFormat.format(startMs)} 开始。${description ? `内容：${description}。` : ''}`
        insert.run(
          'cal-' + event.id,
          event.id,
          title,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
          new Date(Math.max(current, startMs - 15 * 60000)).toISOString(),
          'pending',
          message,
          0,
          time,
          time
        )
        known.add(event.id)
        created++
      }
      return {created, total: known.size}
    })
  }

  function listCalendarReminders() {
    return (db.prepare('SELECT * FROM calendar_event_reminders ORDER BY remind_at, id LIMIT 500')
      .all() as any[]).map(calendarReminderRow)
  }

  function dueCalendarReminders(at = new Date(now()).toISOString(), limit = 50) {
    return (db.prepare(`SELECT * FROM calendar_event_reminders
      WHERE status='pending' AND remind_at <= ? ORDER BY remind_at LIMIT ?`).all(at, limit) as any[])
      .map(calendarReminderRow)
  }

  function claimDueCalendarReminders(at = new Date(now()).toISOString(), limit = 50) {
    return tx(() => {
      const stale = new Date(now() - 60000).toISOString()
      db.prepare("UPDATE calendar_event_reminders SET status='pending', updated_at=? WHERE status='sending' AND updated_at < ?")
        .run(stamp(), stale)
      const due = dueCalendarReminders(at, limit)
      for (const item of due) {
        db.prepare("UPDATE calendar_event_reminders SET status='sending', updated_at=? WHERE id=? AND status='pending'")
          .run(stamp(), item.id)
      }
      return due.filter(item =>
        db.prepare('SELECT status FROM calendar_event_reminders WHERE id=?').get(item.id)?.status === 'sending'
      )
    })
  }

  function finishCalendarReminder(id: string, {sent, error}: {sent: boolean; error?: string}) {
    return tx(() => {
      const row = db.prepare('SELECT * FROM calendar_event_reminders WHERE id=?').get(id) as any
      if (!row) return
      const time = stamp()
      if (sent) {
        db.prepare("UPDATE calendar_event_reminders SET status='sent', sent_at=?, attempts=attempts+1, last_error=NULL, updated_at=? WHERE id=?")
          .run(time, time, id)
        db.prepare('INSERT INTO task_notifications(id,reminder_id,task_id,title,body,created_at) VALUES(?,?,?,?,?,?)')
          .run('note-' + randomUUID(), id, null, '时伴提醒', row.message, time)
      } else {
        const attempts = Number(row.attempts) + 1
        const status = attempts >= 3 ? 'failed' : 'pending'
        db.prepare('UPDATE calendar_event_reminders SET status=?, attempts=?, last_error=?, updated_at=? WHERE id=?')
          .run(status, attempts, (error || '提醒发送失败').slice(0, 500), time, id)
      }
    })
  }

  function snoozeReminder(id: string, minutes: number) {
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 7 * 24 * 60) fail('延后分钟数必须在 1 到 10080 之间')
    const row = db.prepare('SELECT * FROM task_reminders WHERE id=?').get(id) as any
    if (!row) fail('提醒不存在', 404)
    const next = new Date(now() + minutes * 60000).toISOString()
    db.prepare("UPDATE task_reminders SET remind_at=?, status='pending', attempts=0, updated_at=? WHERE id=?").run(next, stamp(), id)
    return reminderRow(db.prepare('SELECT * FROM task_reminders WHERE id=?').get(id))
  }

  function cancelReminder(id: string) {
    const row = db.prepare('SELECT * FROM task_reminders WHERE id=?').get(id) as any
    if (!row) fail('提醒不存在', 404)
    db.prepare("UPDATE task_reminders SET status='cancelled', updated_at=? WHERE id=?").run(stamp(), id)
    return {ok: true, id}
  }

  function notifications(limit = 50) {
    return (db.prepare('SELECT * FROM task_notifications ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(200, limit))) as any[]).map(row => ({
      id: row.id, reminderId: row.reminder_id, taskId: row.task_id, title: row.title,
      body: row.body, createdAt: row.created_at, readAt: row.read_at ?? null
    })) as Notification[]
  }

  function readNotification(id: string) {
    db.prepare('UPDATE task_notifications SET read_at=? WHERE id=?').run(stamp(), id)
    return {ok: true}
  }

  async function addDocument(input: {name: string; data: Uint8Array; mimeType?: string}) {
    const name = text(input.name, 255, '文档名称', true)
    const format = documentFormat(name, input.mimeType)
    const bytes = input.data
    if (bytes.byteLength > DOCUMENT_MAX_BYTES) fail('文档不能超过 10 MB', 400)
    const extracted = await extractDocumentText({name, data: bytes})
    const id = 'doc-' + randomUUID()
    const time = stamp()
    return tx(() => {
      db.prepare(`INSERT INTO documents(id,name,format,mime_type,size_bytes,sha256,text_content,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id, name, format, input.mimeType || documentMime(name), bytes.byteLength, sha256(bytes), extracted.text, time, time)
      queue('document', id)
      return getDocument(id)
    })
  }

  const documentRow = (row: any): DocumentRecord => ({
    id: row.id, name: row.name, format: row.format, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes),
    sha256: row.sha256, chunkCount: Number(row.chunk_count ?? 0), createdAt: row.created_at, updatedAt: row.updated_at
  })

  function listDocuments(limit = 100) {
    return (db.prepare('SELECT id,name,format,mime_type,size_bytes,sha256,chunk_count,created_at,updated_at FROM documents WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as any[]).map(documentRow)
  }

  function getDocument(id: string) {
    const row = db.prepare('SELECT * FROM documents WHERE id=? AND deleted_at IS NULL').get(id) as any
    if (!row) fail('文档不存在或已删除', 404)
    return documentRow(row)
  }

  function documentContent(id: string) {
    const row = db.prepare('SELECT * FROM documents WHERE id=? AND deleted_at IS NULL').get(id) as any
    if (!row) fail('文档不存在或已删除', 404)
    return {row, record: documentRow(row), text: row.text_content as string}
  }

  function deleteDocument(id: string) {
    const row = db.prepare('SELECT * FROM documents WHERE id=? AND deleted_at IS NULL').get(id) as any
    if (!row) fail('文档不存在或已删除', 404)
    return tx(() => {
      db.prepare('UPDATE documents SET deleted_at=?, updated_at=? WHERE id=?').run(stamp(), stamp(), id)
      queue('document', id)
      return {ok: true, id}
    })
  }

  function sourceText(sourceType: VectorSourceType, sourceId: string) {
    if (sourceType === 'task') {
      const row = db.prepare('SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL').get(sourceId) as any
      if (!row) return null
      const task = hydrateOne(row)
      const parts = [task.title, task.description]
      if (task.calendar) {
        parts.push(`时间：${task.calendar.startAt} 至 ${task.calendar.endAt}`, `地点：${task.calendar.location || '未指定'}`)
      }
      if (task.dueAt) parts.push(`截止：${task.dueAt}`)
      return parts.filter(Boolean).join('\n')
    }
    const row = db.prepare('SELECT * FROM documents WHERE id=? AND deleted_at IS NULL').get(sourceId) as any
    return row ? row.text_content as string : null
  }

  function pendingJobs(nowIso = stamp(), limit = 20) {
    return db.prepare("SELECT * FROM index_jobs WHERE status='pending' AND available_at <= ? ORDER BY updated_at LIMIT ?").all(nowIso, limit) as any[]
  }

  function markJobDone(sourceType: VectorSourceType, sourceId: string, chunks: number) {
    const time = stamp()
    if (sourceType === 'document') db.prepare('UPDATE documents SET chunk_count=?, updated_at=? WHERE id=?').run(chunks, time, sourceId)
    db.prepare("UPDATE index_jobs SET status='done', attempts=attempts+1, error=NULL, updated_at=? WHERE source_type=? AND source_id=?").run(time, sourceType, sourceId)
  }

  function markJobFailed(sourceType: VectorSourceType, sourceId: string, error: string) {
    const row = db.prepare('SELECT attempts FROM index_jobs WHERE source_type=? AND source_id=?').get(sourceType, sourceId) as any
    const attempts = Number(row?.attempts ?? 0) + 1
    const status = attempts >= 5 ? 'failed' : 'pending'
    const delay = Math.min(60, 2 ** Math.min(attempts, 5)) * 1000
    const time = stamp()
    db.prepare('UPDATE index_jobs SET status=?, attempts=?, available_at=?, error=?, updated_at=? WHERE source_type=? AND source_id=?')
      .run(status, attempts, new Date(now() + delay).toISOString(), error.slice(0, 500), time, sourceType, sourceId)
  }

  function indexJob(sourceType: VectorSourceType, sourceId: string) {
    return db.prepare('SELECT * FROM index_jobs WHERE source_type=? AND source_id=?').get(sourceType, sourceId) as any
  }

  function lexicalTaskSearch(query: string, filter: {kind?: string; limit?: number} = {}) {
    const q = query.trim()
    if (!q) return []
    const terms = q.split(/\s+/).slice(0, 6)
    const where = ["t.deleted_at IS NULL", "t.status!='cancelled'"]
    const args: any[] = []
    if (filter.kind) { kindValue(filter.kind); where.push('t.kind=?'); args.push(filter.kind) }
    for (const term of terms) {
      const like = `%${escapeLike(term)}%`
      where.push("(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR c.location LIKE ? ESCAPE '\\')")
      args.push(like, like, like)
    }
    const limit = Math.max(1, Math.min(50, Number(filter.limit) || 10))
    const rows = db.prepare(`SELECT t.* FROM tasks t LEFT JOIN task_calendar_events c ON c.task_id=t.id
      WHERE ${where.join(' AND ')} ORDER BY t.updated_at DESC LIMIT ?`).all(...args, limit) as any[]
    return hydrateMany(rows)
  }

  function lexicalDocumentSearch(query: string, limit = 10) {
    const q = query.trim()
    if (!q) return []
    const terms = q.split(/\s+/).slice(0, 6)
    const where = ['deleted_at IS NULL']
    const args: any[] = []
    for (const term of terms) {
      where.push("(name LIKE ? ESCAPE '\\' OR text_content LIKE ? ESCAPE '\\')")
      const like = `%${escapeLike(term)}%`
      args.push(like, like)
    }
    return (db.prepare(`SELECT id,name,format,mime_type,size_bytes,sha256,chunk_count,created_at,updated_at FROM documents
      WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`).all(...args, Math.max(1, Math.min(50, limit))) as any[]).map(documentRow)
  }

  return {
    db, vector, now, tx,
    tasks: {
      create: createTask, update: updateTask, complete: completeTask, get: getTask,
      list: listTasks, remove: deleteTask, listCalendar, conflicts: conflictRows, freeSlots,
      lexicalSearch: lexicalTaskSearch
    },
    calendar: {
      list: listCalendar, conflicts: conflictRows, freeSlots,
      create: (input: any, options?: any) => createTask({...input, kind: 'calendar_event'}, options)
    },
    reminders: {
      create: createReminder, list: listReminders, due: dueReminders, claim: claimDueReminders,
      finish: finishReminder, snooze: snoozeReminder, cancel: cancelReminder,
      notifications, readNotification
    },
    calendarReminders: {
      sync: syncCalendarReminders, list: listCalendarReminders,
      due: dueCalendarReminders, claim: claimDueCalendarReminders, finish: finishCalendarReminder
    },
    documents: {
      add: addDocument, list: listDocuments, get: getDocument, content: documentContent,
      remove: deleteDocument, lexicalSearch: lexicalDocumentSearch
    },
    index: { queue, sourceText, pendingJobs, markJobDone, markJobFailed, get: indexJob }
  }
}

export type TempoStore = ReturnType<typeof openTempoStore>

function chunks<T>(items: T[], size: number) {
  const output: T[][] = []
  for (let i = 0; i < items.length; i += size) output.push(items.slice(i, i + size))
  return output
}
