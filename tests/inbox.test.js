import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createInbox} from '../server/inbox.ts';

test('a finalized segment is durable before routing, and retries consume it once',async()=>{
  const db=new DatabaseSync(':memory:'); const inbox=createInbox(db);
  const seg={id:'s1',sequence:1,rawText:'只写风险',text:'只写风险'};
  inbox.record({connectionId:'c',segments:[seg]});
  assert.equal(createInbox(db).pending()[0].id,'s1');
  const m={id:'u1',text:seg.text,segmentIds:['s1']};
  assert.equal(inbox.claim(m),true);
  assert.equal(inbox.unfinished()[0].id,m.id);
  assert.throws(()=>inbox.claim({...m,id:'different'}));
  inbox.done(m.id);
  assert.equal(inbox.claim(m),false);
  inbox.record({connectionId:'c',segments:[seg]});
  assert.deepEqual(inbox.pending(),[]);
  db.close();
});

test('discarded segments cannot reappear through a late update',()=>{
  const db=new DatabaseSync(':memory:'); const inbox=createInbox(db);
  const data={connectionId:'c',segments:[{id:'s',sequence:2,text:'a'}]};
  inbox.record(data);inbox.discard(['s']);inbox.record(data);
  assert.equal(inbox.pending().length,0);
  assert.throws(()=>inbox.claim({id:'m',text:'a',segmentIds:['s']}));
  db.close();
});

test('permanently rejected text does not block all subsequent approvals',()=>{
  const db=new DatabaseSync(':memory:');const inbox=createInbox(db);
  const m={id:'rejected',text:'同一个编号冲突了'};
  inbox.claim(m);inbox.reject(m.id);
  assert.equal(inbox.hasPending(),false);
  assert.throws(()=>inbox.claim(m));
  assert.deepEqual(inbox.unfinished(),[]);
  db.close();
});
