import type {DatabaseSync} from 'node:sqlite';
type Input=Record<string,any>;
function error(message:string,status=400):never{throw Object.assign(new Error(message),{status});}
function id(value:unknown):value is string{return typeof value==='string' && value.length>0 && value.length<=160;}
export function createInbox(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS entry_segments(
    id TEXT PRIMARY KEY, connection TEXT NOT NULL, capture INTEGER NOT NULL,
    data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', message TEXT
  ); CREATE TABLE IF NOT EXISTS entry_deliveries(id TEXT PRIMARY KEY, data TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS entry_onsets(sequence INTEGER PRIMARY KEY AUTOINCREMENT, segment TEXT NOT NULL UNIQUE);`);
  const saveOnset=db.prepare('INSERT OR IGNORE INTO entry_onsets(segment) VALUES(?)');
  const getOnset=db.prepare('SELECT sequence FROM entry_onsets WHERE segment=?');
  function observeOnset(segmentId:string){
    if(!id(segmentId))error('语音段标识无效');
    // Prefer the server-received onset. A replayed final without its onset still receives an order.
    const prior=getOnset.get(segmentId);
    if(prior)return Number(prior.sequence);
    saveOnset.run(segmentId);
    return Number(getOnset.get(segmentId)!.sequence);
  }
  function transaction<T>(fn:()=>T) {
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  function ids(value:unknown):string[]{
    if(!Array.isArray(value)||value.length>200||!value.every(id)) error('无效的语音段标识');
    return [...new Set(value as string[])];
  }
  const save=db.prepare(`INSERT INTO entry_segments(id,connection,capture,data) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE entry_segments.state='pending' AND entry_segments.connection=excluded.connection`);
  function record(data:Input){
    if(!id(data.connectionId)||!Array.isArray(data.segments)||data.segments.length>200)error('语音段格式无效');
    transaction(()=>{
      for(const s of data.segments){
        if(!s || !id(s.id)||typeof s.text!=='string'||s.text.length>16_000)error('无效的语音段内容');
        const onset=observeOnset(s.captureId||s.id);
        const segment={...s,connectionId:data.connectionId,globalSequence:onset};
        save.run(s.id,data.connectionId,onset,JSON.stringify(segment));
      }
    });
  }
  function claim(message:Input){
    return transaction(()=>{
      const old=db.prepare('SELECT data,done FROM entry_deliveries WHERE id=?').get(message.id);
      if(old){
        if(JSON.parse(String(old.data)).text!==message.text)error('同一消息编号的内容发生了变化',409);
        if(Number(old.done)<0)error('这次提交已被拒绝，请查看草稿并使用新的提交编号',409);
        return !old.done;
      }
      for(const segmentId of ids(message.segmentIds??[])){
        const row=db.prepare('SELECT state FROM entry_segments WHERE id=?').get(segmentId);
        if(!row)error('语音段尚未保存，请重试',409);
        if(row.state!=='pending')error('该语音段已提交或已丢弃',409);
        db.prepare("UPDATE entry_segments SET state='claimed',message=? WHERE id=?").run(message.id,segmentId);
      }
      db.prepare('INSERT INTO entry_deliveries(id,data) VALUES(?,?)').run(message.id,JSON.stringify(message));
      return true;
    });
  }
  return {
    record,claim,observeOnset,
    // Routing uses the persisted first delivery and the finalized captures it actually claimed.
    delivery(key:string) {
      const row=db.prepare('SELECT data FROM entry_deliveries WHERE id=?').get(key);
      const input=JSON.parse(String(row!.data));
      if(input.segmentIds?.length) {
        const captures=db.prepare('SELECT data FROM entry_segments WHERE id=? AND message=?');
        input.segments=input.segmentIds.map((id:string)=>JSON.parse(String(captures.get(id,key)!.data)));
        for(const field of ['approvalId','questionId','draftId','draftRevision','draftSelected','sendContextId','sendPermissionVersion']) {
          if(input.segments.some((s:Input)=>(s[field]??null)!==(input[field]??null)||s.connectionId!==input.connectionId)){
            input.cardContextMismatch=true;delete input[field];
          }
        }
        if(input.cardChoices && input.segments.some((s:Input)=>JSON.stringify(s.cardChoices)!==JSON.stringify(input.cardChoices)))delete input.cardChoices;
        input.edited=input.edited===true||input.segments.some((s:Input)=>s.edited===true);
        if(!input.edited)input.rawText=input.segments.map((s:Input)=>s.rawText??s.text).join(' ');
      }
      return input;
    },
    sequence:()=>Number(db.prepare("SELECT COALESCE(MAX(CAST(json_extract(data,'$.sequence') AS INTEGER)),0) AS n FROM entry_segments").get()!.n),
    hasPending:()=>Boolean(db.prepare("SELECT 1 FROM entry_segments WHERE state='pending' LIMIT 1").get() || db.prepare('SELECT 1 FROM entry_deliveries WHERE done=0 LIMIT 1').get()),
    pending:()=>db.prepare("SELECT data FROM entry_segments WHERE state='pending' ORDER BY capture,rowid").all().map(r=>JSON.parse(String(r.data))),
    discard:(list:unknown)=>transaction(()=>{for(const key of ids(list))db.prepare("UPDATE entry_segments SET state='discarded' WHERE id=? AND state='pending'").run(key);}),
    unfinished:()=>db.prepare('SELECT data FROM entry_deliveries WHERE done=0 ORDER BY rowid').all().map(r=>JSON.parse(String(r.data))),
    done:(key:string)=>transaction(()=>{
      db.prepare('UPDATE entry_deliveries SET done=1 WHERE id=?').run(key);
      db.prepare("UPDATE entry_segments SET state='submitted' WHERE message=?").run(key);
    }),
    reject:(key:string)=>transaction(()=>{
      db.prepare('UPDATE entry_deliveries SET done=-1 WHERE id=? AND done=0').run(key);
      db.prepare("UPDATE entry_segments SET state='pending',message=NULL WHERE message=? AND state='claimed'").run(key);
    }),
  };
}
