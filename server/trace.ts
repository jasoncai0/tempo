import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LlmProvider, SpeechToTextProvider, TextToSpeechProvider } from './tempo-providers.ts'

export const TRACE_FIELD_LIMIT = 16_000
export type TraceStatus = 'running' | 'ok' | 'error'

export type TraceSpan = {
  id: string
  traceId: string
  parentId: string | null
  name: string
  kind: string
  status: TraceStatus
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  input: unknown
  output: unknown
  error: string | null
  metadata: unknown
  sequence: number
}

export type TraceSummary = {
  id: string
  name: string
  kind: string
  status: TraceStatus
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  metadata: unknown
  spanCount: number
}

type OpenSpan = { traceId: string; parentId: string | null; name: string; kind: string; input: unknown; metadata?: unknown }
type FinishSpan = { output?: unknown; error?: unknown; status?: TraceStatus }
type StoreOptions = { now?: () => number; onChange?: () => void; maxTraces?: number }
type TraceContext = { traceId: string; spanId: string }

const SENSITIVE_KEY = /^(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|cookie|set-cookie)$/i
const SECRET_TEXT = /(?:\bsk-[A-Za-z0-9_-]{8,}\b|\bBearer\s+[A-Za-z0-9._-]{8,}\b)/g

function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return value.replace(SECRET_TEXT, '[已脱敏]')
  if (!value || typeof value !== 'object') return value
  if (seen.has(value as object)) return '[循环引用]'
  seen.add(value as object)
  if (Array.isArray(value)) return value.map(item => redact(item, seen))
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = SENSITIVE_KEY.test(key) ? '[已脱敏]' : redact(item, seen)
  }
  return result
}

function packField(value: unknown): string | null {
  if (value === undefined) return null
  let text: string
  try {
    text = JSON.stringify(redact(value), (_key, item) => typeof item === 'bigint' ? String(item) : item)
  } catch {
    text = JSON.stringify({ text: String(value) })
  }
  if (text.length <= TRACE_FIELD_LIMIT) return text
  return JSON.stringify({
    __tempoTruncated: true,
    originalLength: text.length,
    text: text.slice(0, TRACE_FIELD_LIMIT),
  })
}

function unpackField(value: string | null): unknown {
  if (value === null) return null
  try { return JSON.parse(value) } catch { return value }
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : (error as any)?.message || String(error)
  return text.replace(SECRET_TEXT, '[已脱敏]').slice(0, 4000)
}

export function openTraceStore(db: DatabaseSync, options: StoreOptions = {}) {
  const now = options.now || Date.now
  const onChange = options.onChange || (() => {})
  const maxTraces = options.maxTraces ?? 200
  db.exec(`CREATE TABLE IF NOT EXISTS viki_trace_spans (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    trace_id TEXT NOT NULL,
    parent_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    duration_ms INTEGER,
    input TEXT,
    output TEXT,
    error TEXT,
    metadata TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_viki_trace_spans_trace ON viki_trace_spans(trace_id, seq);
  CREATE INDEX IF NOT EXISTS idx_viki_trace_spans_root ON viki_trace_spans(parent_id, seq);`)
  const insert = db.prepare(`INSERT INTO viki_trace_spans
    (id,trace_id,parent_id,name,kind,status,started_at,input,metadata) VALUES (?,?,?,?,?,?,?,?,?)`)
  const finish = db.prepare(`UPDATE viki_trace_spans
    SET status=?, ended_at=?, duration_ms=?, output=?, error=? WHERE id=?`)
  const selectSpan = db.prepare('SELECT * FROM viki_trace_spans WHERE id=?')
  const selectTrace = db.prepare('SELECT * FROM viki_trace_spans WHERE trace_id=? ORDER BY seq')
  const selectRootByTurn = db.prepare(`SELECT id,trace_id FROM viki_trace_spans
    WHERE parent_id IS NULL AND json_extract(metadata,'$.turnId')=?
    ORDER BY CASE WHEN name LIKE '用户轮次%' THEN 0 ELSE 1 END, seq DESC LIMIT 1`)
  const selectRoots = db.prepare(`SELECT id,trace_id,name,kind,status,started_at,ended_at,duration_ms,metadata
    FROM viki_trace_spans WHERE parent_id IS NULL ORDER BY seq DESC`)
  const selectRootsByTurn = db.prepare(`SELECT id,trace_id,name,kind,status,started_at,ended_at,duration_ms,metadata
    FROM viki_trace_spans WHERE parent_id IS NULL AND json_extract(metadata,'$.turnId')=? ORDER BY seq`)
  const selectSpansForTraces = db.prepare(`SELECT * FROM viki_trace_spans
    WHERE trace_id IN (SELECT value FROM json_each(?)) ORDER BY seq`)
  const countForTraces = db.prepare(`SELECT trace_id, COUNT(*) AS count FROM viki_trace_spans
    WHERE trace_id IN (SELECT value FROM json_each(?)) GROUP BY trace_id`)
  const removeTrace = db.prepare('DELETE FROM viki_trace_spans WHERE trace_id=?')

  function turnIdFromMetadata(value: unknown): string {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const turnId = (value as { turnId?: unknown }).turnId
    return typeof turnId === 'string' ? turnId : ''
  }

  function groupRoots(rows: any[]): any[][] {
    const groups = new Map<string, any[]>()
    const result: any[][] = []
    for (const row of rows) {
      const turnId = turnIdFromMetadata(unpackField(row.metadata))
      if (!turnId) {
        result.push([row])
        continue
      }
      const group = groups.get(turnId)
      if (group) group.push(row)
      else {
        const next = [row]
        groups.set(turnId, next)
        result.push(next)
      }
    }
    return result
  }

  function userRoot(rows: any[]): any {
    return rows.find(row => String(row.name || '').startsWith('用户轮次')) || rows[0]
  }

  const changed = () => {
    try { onChange() } catch { /* observers must not break tracing */ }
  }

  function spanFromRow(row: any): TraceSpan {
    return {
      id: row.id,
      traceId: row.trace_id,
      parentId: row.parent_id,
      name: row.name,
      kind: row.kind,
      status: row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      durationMs: row.duration_ms,
      input: unpackField(row.input),
      output: unpackField(row.output),
      error: row.error,
      metadata: unpackField(row.metadata),
      sequence: Number(row.seq),
    }
  }

  function insertSpan(open: OpenSpan): string {
    const id = randomUUID()
    const traceId = open.traceId || id
    insert.run(id, traceId, open.parentId, open.name, open.kind, 'running', new Date(now()).toISOString(),
      packField(open.input), packField(open.metadata))
    changed()
    return id
  }

  function prune() {
    if (!Number.isFinite(maxTraces) || maxTraces < 1) return
    const roots = selectRoots.all() as any[]
    for (const group of groupRoots(roots).slice(maxTraces)) {
      for (const root of group) removeTrace.run(root.trace_id)
    }
  }

  function startTrace(name: string, input?: unknown, metadata?: unknown, kind = 'trace'): string {
    return insertSpan({ traceId: '', parentId: null, name, kind, input, metadata })
  }

  function startSpan({ traceId, parentId, name, kind, input, metadata }: {
    traceId: string; parentId: string | null; name: string; kind: string; input?: unknown; metadata?: unknown
  }): string {
    return insertSpan({ traceId, parentId, name, kind, input, metadata })
  }

  function finishSpan(id: string, fields: FinishSpan = {}) {
    const row = selectSpan.get(id) as any
    if (!row) return
    const started = Date.parse(row.started_at)
    const at = now()
    const status = fields.status || (fields.error !== undefined ? 'error' : 'ok')
    finish.run(status, new Date(at).toISOString(), Number.isFinite(started) ? Math.max(0, at - started) : null,
      packField(fields.output), fields.error === undefined ? null : errorText(fields.error), id)
    if (row.parent_id === null) prune()
    changed()
  }

  function listTraces(options: { limit?: number } = {}): TraceSummary[] {
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 50))
    const roots = selectRoots.all() as any[]
    if (!roots.length) return []
    const groups = groupRoots(roots).slice(0, limit)
    const traceIds = groups.flatMap(group => group.map(row => row.trace_id))
    const counts = new Map<string, number>()
    for (const row of countForTraces.all(JSON.stringify(traceIds)) as any[]) {
      counts.set(row.trace_id, Number(row.count))
    }
    return groups.map(group => {
      const row = userRoot(group)
      return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        status: row.status,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        durationMs: row.duration_ms,
        metadata: unpackField(row.metadata),
        spanCount: group.reduce((total, item) => total + (counts.get(item.trace_id) ?? 0), 0),
      }
    })
  }

  function getTrace(traceId: string) {
    const selected = selectSpan.get(traceId) as any
    if (!selected) return undefined
    const selectedRoot = selected.parent_id === null
      ? selected
      : (selectTrace.all(selected.trace_id) as any[]).find(row => row.parent_id === null) || selected
    const turnId = selectedRoot.parent_id === null ? turnIdFromMetadata(unpackField(selectedRoot.metadata)) : ''
    const roots = turnId ? selectRootsByTurn.all(turnId) as any[] : [selectedRoot]
    if (!roots.length) return undefined
    const root = userRoot(roots)
    const traceIds = roots.map(row => row.trace_id)
    const spans = (selectSpansForTraces.all(JSON.stringify(traceIds)) as any[]).map(spanFromRow)
    for (const span of spans) {
      if (span.parentId === null && span.id !== root.id) span.parentId = root.id
    }
    if (!spans.length) return undefined
    return { trace: spans.find(span => span.parentId === null) || spans[0], spans }
  }

  function findRootByTurn(turnId: string): {id: string; traceId: string} | undefined {
    const row = selectRootByTurn.get(turnId) as {id: string; trace_id: string} | undefined
    return row ? {id: row.id, traceId: row.trace_id} : undefined
  }

  function revision(): string {
    const row = db.prepare(`SELECT COALESCE(MAX(seq),0) AS seq, COUNT(*) AS count,
      COALESCE(SUM(CASE WHEN ended_at IS NULL THEN 0 ELSE 1 END),0) AS ended FROM viki_trace_spans`).get() as any
    return `${row?.seq || 0}:${row?.count || 0}:${row?.ended || 0}`
  }

  return { startTrace, startSpan, finishSpan, listTraces, getTrace, findRootByTurn, revision }
}

export type TraceStore = ReturnType<typeof openTraceStore>
export type Tracer = {
  store: TraceStore
  runTrace<T>(name: string, input: unknown, fn: () => Promise<T> | T, options?: { metadata?: unknown; kind?: string }): Promise<T>
  runSpan<T>(name: string, kind: string, input: unknown, fn: () => Promise<T> | T, options?: { metadata?: unknown }): Promise<T>
  runSpanInTurn<T>(turnId: string, name: string, kind: string, input: unknown, fn: () => Promise<T> | T, options?: { metadata?: unknown }): Promise<T>
  runInTurn<T>(turnId: string, fn: () => Promise<T> | T): Promise<T>
}

export function createTracer(store: TraceStore): Tracer {
  const context = new AsyncLocalStorage<TraceContext>()
  async function runTrace<T>(name: string, input: unknown, fn: () => Promise<T> | T, options: { metadata?: unknown; kind?: string } = {}): Promise<T> {
    const id = store.startTrace(name, input, options.metadata, options.kind || 'trace')
    try {
      const result = await context.run({ traceId: id, spanId: id }, fn)
      store.finishSpan(id, { output: result })
      return result
    } catch (error) {
      store.finishSpan(id, { error })
      throw error
    }
  }
  async function runSpan<T>(name: string, kind: string, input: unknown, fn: () => Promise<T> | T, options: { metadata?: unknown } = {}): Promise<T> {
    const current = context.getStore()
    if (!current) return runTrace(name, input, fn, { metadata: options.metadata, kind })
    const id = store.startSpan({
      traceId: current.traceId,
      parentId: current.spanId,
      name,
      kind,
      input,
      metadata: options.metadata,
    })
    try {
      const result = await context.run({ traceId: current.traceId, spanId: id }, fn)
      store.finishSpan(id, { output: result })
      return result
    } catch (error) {
      store.finishSpan(id, { error })
      throw error
    }
  }

  async function runSpanInTurn<T>(
    turnId: string,
    name: string,
    kind: string,
    input: unknown,
    fn: () => Promise<T> | T,
    options: { metadata?: unknown } = {},
  ): Promise<T> {
    const root = store.findRootByTurn(turnId)
    if (!root) return runTrace(name, input, fn, { metadata: options.metadata, kind })
    const id = store.startSpan({
      traceId: root.traceId,
      parentId: root.id,
      name,
      kind,
      input,
      metadata: options.metadata,
    })
    try {
      const result = await context.run({ traceId: root.traceId, spanId: id }, fn)
      store.finishSpan(id, { output: result })
      return result
    } catch (error) {
      store.finishSpan(id, { error })
      throw error
    }
  }

  async function runInTurn<T>(turnId: string, fn: () => Promise<T> | T): Promise<T> {
    const root = store.findRootByTurn(turnId)
    if (!root) return fn()
    return context.run({ traceId: root.traceId, spanId: root.id }, fn)
  }

  return { store, runTrace, runSpan, runSpanInTurn, runInTurn }
}

export function tracedLlmProvider(provider: LlmProvider, tracer: Tracer): LlmProvider {
  return {
    ...provider,
    async chat(messages, options = {}) {
      return tracer.runSpan(
        `LLM · ${provider.id}`,
        'generation',
        { messages, tools: options.tools ?? [] },
        () => provider.chat(messages, options),
        { metadata: { provider: provider.id, model: provider.model, toolCount: options.tools?.length ?? 0 } },
      )
    },
  }
}

export function tracedSttProvider(provider: SpeechToTextProvider, tracer: Tracer): SpeechToTextProvider {
  return {
    ...provider,
    async transcribe(audio, options = {}) {
      let result: string | undefined
      await tracer.runSpan(`STT · ${provider.id}`, 'speech', {
        mimeType: options.mimeType || 'audio/wav',
        bytes: audio.byteLength,
      }, async () => {
        result = await provider.transcribe(audio, options)
        return { textLength: result.length, text: result }
      }, { metadata: { provider: provider.id, model: provider.model } })
      return result ?? ''
    },
  }
}

export function tracedTtsProvider(provider: TextToSpeechProvider, tracer: Tracer): TextToSpeechProvider {
  const wrapped: TextToSpeechProvider = {
    ...provider,
    async synthesize(text, options = {}) {
      let result: Awaited<ReturnType<TextToSpeechProvider['synthesize']>> | undefined
      await tracer.runSpan(`TTS · ${provider.id}`, 'speech', {
        voice: options.voice,
        format: options.format || 'mp3',
        textLength: text.length,
      }, async () => {
        result = await provider.synthesize(text, options)
        return { mimeType: result.mimeType, bytes: result.audio.byteLength }
      }, { metadata: { provider: provider.id, model: provider.model } })
      if (!result) throw new Error('语音合成未返回结果')
      return result
    },
  }
  if (provider.streamSynthesize) {
    wrapped.streamSynthesize = async (text, options = {}) => {
      let result: Awaited<ReturnType<NonNullable<TextToSpeechProvider['streamSynthesize']>>> | undefined
      await tracer.runSpan(`TTS 流 · ${provider.id}`, 'speech', {
        voice: options.voice,
        format: options.format || 'mp3',
        textLength: text.length,
        stream: true,
      }, async () => {
        result = await provider.streamSynthesize!(text, options)
        return { mimeType: result.mimeType, stream: true }
      }, { metadata: { provider: provider.id, model: provider.model } })
      if (!result) throw new Error('语音合成未返回流')
      return result
    }
  }
  return wrapped
}
