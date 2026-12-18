import type {DatabaseSync} from 'node:sqlite'
import {getLoadablePath} from 'sqlite-vec'

export type VectorSourceType = 'task' | 'document'
export type VectorHit = {
  sourceType: VectorSourceType
  sourceId: string
  chunkIndex: number
  content: string
  distance: number
  score: number
}

function blob(values: number[]) {
  const floats = Float32Array.from(values)
  return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength)
}

function vectorText(value: string | undefined) {
  return value ? value.trim() : ''
}

export function openVectorStore(db: DatabaseSync, dimension: number) {
  db.enableLoadExtension(true)
  if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > 16000) {
    throw new Error('向量维度无效')
  }
  db.loadExtension(getLoadablePath())
  db.exec(`CREATE TABLE IF NOT EXISTS tempo_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      vec_rowid INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_type, source_id, chunk_index)
    );
    CREATE INDEX IF NOT EXISTS chunks_source ON chunks(source_type, source_id);
    CREATE INDEX IF NOT EXISTS chunks_vec ON chunks(vec_rowid);`)
  const meta = db.prepare('SELECT value FROM tempo_meta WHERE key=?')
  const current = meta.get('vector_dim') as {value?: string} | undefined
  if (current && current.value !== String(dimension)) {
    // Changing the embedding model can change the vector size. The queue is
    // marked pending again so the local index rebuilds from source text.
    db.exec('DROP TABLE IF EXISTS vec_chunks; DELETE FROM chunks; UPDATE index_jobs SET status=\'pending\', attempts=0, available_at=created_at, error=NULL')
  }
  db.prepare('INSERT INTO tempo_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('vector_dim', String(dimension))
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(embedding float[${dimension}] distance_metric=cosine)`)

  const oldRows = db.prepare('SELECT vec_rowid FROM chunks WHERE source_type=? AND source_id=? AND vec_rowid IS NOT NULL')
  const deleteVector = db.prepare('DELETE FROM vec_chunks WHERE rowid=?')
  const deleteChunks = db.prepare('DELETE FROM chunks WHERE source_type=? AND source_id=?')
  const insertChunk = db.prepare('INSERT INTO chunks(source_type,source_id,chunk_index,content,created_at,updated_at) VALUES(?,?,?,?,?,?)')
  const insertVector = db.prepare('INSERT INTO vec_chunks(embedding) VALUES(?)')
  const setRow = db.prepare('UPDATE chunks SET vec_rowid=? WHERE id=?')
  const lookupChunk = db.prepare('SELECT source_type, source_id, chunk_index, content FROM chunks WHERE vec_rowid=?')
  const lookupBySource = db.prepare('SELECT source_type, source_id, chunk_index, content, vec_rowid FROM chunks WHERE source_type=? AND source_id=? ORDER BY chunk_index')
  const searchVector = db.prepare('SELECT rowid, distance FROM vec_chunks WHERE embedding MATCH ? AND k=?')

  const remove = (sourceType: VectorSourceType, sourceId: string) => {
    const rows = oldRows.all(sourceType, sourceId) as Array<{vec_rowid: number}>
    for (const row of rows) deleteVector.run(row.vec_rowid)
    deleteChunks.run(sourceType, sourceId)
  }

  return {
    dimension,
    sourceChunks(sourceType: VectorSourceType, sourceId: string) {
      return lookupBySource.all(sourceType, sourceId) as Array<{
        source_type: string; source_id: string; chunk_index: number; content: string; vec_rowid: number | null
      }>
    },
    replace(sourceType: VectorSourceType, sourceId: string, contents: string[], embeddings: number[][]) {
      if (contents.length !== embeddings.length) throw new Error('分块数量与向量数量不一致')
      for (const [index, vector] of embeddings.entries()) {
        if (!Array.isArray(vector) || vector.length !== dimension) throw new Error(`向量维度不是 ${dimension}`)
        if (!vector.every(value => typeof value === 'number' && Number.isFinite(value))) throw new Error('向量包含无效数值')
        if (!contents[index]?.trim()) throw new Error('索引分块不能为空')
      }
      remove(sourceType, sourceId)
      const now = new Date().toISOString()
      for (const [index, content] of contents.entries()) {
        const id = Number(insertChunk.run(sourceType, sourceId, index, content, now, now).lastInsertRowid)
        const rowid = Number(insertVector.run(blob(embeddings[index])).lastInsertRowid)
        setRow.run(rowid, id)
      }
    },
    search(query: number[], k: number, sourceType?: VectorSourceType): VectorHit[] {
      if (query.length !== dimension) throw new Error(`查询向量维度不是 ${dimension}`)
      if (!query.every(value => typeof value === 'number' && Number.isFinite(value))) throw new Error('查询向量包含无效数值')
      const limit = Math.max(1, Math.min(100, Math.floor(k)))
      // Ask for extra neighbours when a source filter can discard some of them.
      const rows = searchVector.all(blob(query), sourceType ? Math.min(100, limit * 4) : limit) as Array<{rowid: number; distance: number}>
      const hits: VectorHit[] = []
      for (const row of rows) {
        const chunk = lookupChunk.get(row.rowid) as {
          source_type: VectorSourceType; source_id: string; chunk_index: number; content: string
        } | undefined
        if (!chunk) continue
        if (sourceType && chunk.source_type !== sourceType) continue
        hits.push({
          sourceType: chunk.source_type,
          sourceId: chunk.source_id,
          chunkIndex: chunk.chunk_index,
          content: chunk.content,
          distance: row.distance,
          score: 1 - row.distance
        })
        if (hits.length >= limit) break
      }
      return hits
    }
  }
}

export type VectorStore = ReturnType<typeof openVectorStore>

export function cleanEmbeddingText(value: unknown) {
  return vectorText(typeof value === 'string' ? value : '')
}
