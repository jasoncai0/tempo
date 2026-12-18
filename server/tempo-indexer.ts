import {chunkText} from './document-text.ts'
import type {EmbeddingProvider} from './tempo-providers.ts'
import type {TempoStore} from './tempo-store.ts'
import type {VectorSourceType} from './vector-store.ts'

export function createTempoIndexer(store: TempoStore, embedder: EmbeddingProvider) {
  async function indexOne(job: any) {
    const sourceType = job.source_type as VectorSourceType
    const sourceId = job.source_id as string
    const text = store.index.sourceText(sourceType, sourceId)
    if (text === null || !text.trim()) {
      store.tx(() => {
        store.vector.replace(sourceType, sourceId, [], [])
        store.index.markJobDone(sourceType, sourceId, 0)
      })
      return
    }
    const pieces = chunkText(text, 700, 80)
    const embeddings = await embedder.embed(pieces)
    store.tx(() => {
      store.vector.replace(sourceType, sourceId, pieces, embeddings)
      store.index.markJobDone(sourceType, sourceId, pieces.length)
    })
  }

  async function processPending(options: {limit?: number} = {}) {
    if (!embedder.available) {
      return {processed: 0, done: 0, failed: 0, errors: [embedder.reason || 'Embedding 供应商不可用']}
    }
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 10))
    const jobs = store.index.pendingJobs(new Date(store.now()).toISOString(), limit)
    let done = 0
    let failed = 0
    const errors: string[] = []
    for (const job of jobs) {
      try {
        await indexOne(job)
        done++
      } catch (error: any) {
        failed++
        const message = error?.message || '索引失败'
        errors.push(message)
        store.index.markJobFailed(job.source_type, job.source_id, message)
      }
    }
    return {processed: jobs.length, done, failed, errors}
  }

  async function waitForSource(sourceType: VectorSourceType, sourceId: string, options: {limit?: number} = {}) {
    // Indexing is intentionally a queue, not a request-path side effect. For
    // callers that need a fresh search right after a write we drain the queue
    // synchronously, still through the same persistent job table.
    let result = await processPending(options)
    const job = store.index.get(sourceType, sourceId)
    while (job && job.status === 'pending' && job.available_at <= new Date(store.now()).toISOString()) {
      const next = await processPending(options)
      result = next
      if (!next.processed) break
    }
    return result
  }

  return {indexOne, processPending, waitForSource}
}

export type TempoIndexer = ReturnType<typeof createTempoIndexer>
