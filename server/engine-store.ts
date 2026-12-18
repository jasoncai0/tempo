import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

export type RecordData = {id: string; [key: string]: any}
export const uid = (prefix: string) => prefix + '-' + randomUUID()

// The demo has one local user and one global session. Each business object is
// persisted separately, so the mailbox and the executor can commit independently.
export function openStore(db: DatabaseSync, now: () => number, emit: () => void) {
  db.exec(`CREATE TABLE IF NOT EXISTS viki_records (
    kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(kind,id)
  );
  CREATE TABLE IF NOT EXISTS viki_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL
  );`)
  const lookup = db.prepare('SELECT data FROM viki_records WHERE kind=? AND id=?')
  const list = db.prepare('SELECT data FROM viki_records WHERE kind=? ORDER BY rowid')
  const put = db.prepare('INSERT INTO viki_records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data')
  const removeOne = db.prepare('DELETE FROM viki_records WHERE kind=? AND id=?')
  const removeKind = db.prepare('DELETE FROM viki_records WHERE kind=?')
  const append = db.prepare('INSERT INTO viki_events(data) VALUES(?)')
  const recent = db.prepare('SELECT * FROM (SELECT sequence,data FROM viki_events ORDER BY sequence DESC LIMIT 350) ORDER BY sequence')
  const seq = db.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM viki_events')
  const stamp = () => new Date(now()).toISOString()
  return {
    stamp,
    get(kind:string,id:string):RecordData|undefined {
      const row = lookup.get(kind,id)
      if (row) return JSON.parse(row.data as string)
    },
    all(kind:string):RecordData[] { return list.all(kind).map(r=>JSON.parse(r.data as string)) },
    save(kind:string, value:RecordData) { put.run(kind,value.id,JSON.stringify(value)); return value },
    remove(kind:string,id:string) { removeOne.run(kind,id) },
    clear(kind:string) { removeKind.run(kind) },
    event(type:string,text:string,details:object={}) {
      const data = {type,text,createdAt:stamp(),sessionId:'global',...details}
      return Number(append.run(JSON.stringify(data)).lastInsertRowid)
    },
    events() { return recent.all().map(r=>({id:'event-'+r.sequence,sequence:r.sequence,...JSON.parse(r.data as string)})) },
    sequence() { return Number(seq.get()?.n) },
    tx<T>(fn:()=>T):T {
      db.exec('BEGIN IMMEDIATE')
      let result:T
      try { result=fn(); db.exec('COMMIT') }
      catch (error) { db.exec('ROLLBACK'); throw error }
      emit()
      return result
    }
  }
}
