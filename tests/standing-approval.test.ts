import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {createEngine} from '../server/engine.ts';
import {createInbox} from '../server/inbox.ts';
import {createDemoHttp} from '../server/http.ts';

async function fixture(t:any,shared?:DatabaseSync,options:{approvalTtlMs?:number}={}){
  const db=shared??new DatabaseSync(':memory:');
  let clock=Date.now();
  const engine=createEngine({db,delayMs:8,now:()=>clock,...options});const inbox=createInbox(db);
  const http=createDemoHttp({engine,inbox,handleVoice:async()=>false});
  await new Promise<void>(ok=>http.server.listen(0,'127.0.0.1',ok));
  const url='http://127.0.0.1:'+(http.server.address() as any).port;
  let closed=false;async function close(){if(closed)return;closed=true;await http.close();engine.close();}
  t.after(async()=>{await close();if(!shared)db.close()});
  const state=()=>engine.snapshot();
  const post=async(path:string,body:any)=>{
    const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({clientId:'tab',...body})});
    return {status:r.status,data:await r.json()};
  };
  const context=()=>({sendContextId:state().sendContextId,sendPermissionVersion:state().sendPermission?.version});
  async function say(text:string,binding:any={},voice=false){
    const id=randomUUID(), fields={...context(),...binding};
    const s={id,connectionId:'mic',rawText:text,text,final:true,...fields};
    if(voice)await post('/api/inbox/segments',{connectionId:'mic',segments:[s]});
    const r=await post('/api/message',{id,text,...fields,...voice?{mode:'auto',rawText:text,segmentIds:[id],segments:[s],connectionId:'mic'}:{mode:'typed'}});
    assert.equal(r.status,200);return r.data.state.messages.find((m:any)=>m.id===id);
  }
  async function until(predicate:(s:any)=>boolean){for(let i=0;i<100&&!predicate(state());i++)await wait(4);assert.ok(predicate(state()));return state();}
  async function draft(name:string){await say('给 '+name+' 写一封邮件，正文：下周一碰面。');return (await until(s=>s.tasks.some(x=>x.recipient===name&&x.status==='draft'))).tasks.find(x=>x.recipient===name&&x.status==='draft');}
  const act=(type:string,fields:any={})=>post('/api/action',{type,...fields});
  const consume=(m:any)=>act('confirmSpoken',{turnId:m.id,approvalId:m.speechApprovalId});
  return {db,state,context,say,until,draft,act,consume,post,close,advance:(ms:number)=>{clock+=ms}};
}
const binding=(d:any)=>({draftId:d.id,draftRevision:d.revision});

test('one typed or spoken confirmation sends the presented revision once without showing another preview',async t=>{
  for(const voice of [true,false]){
    const h=await fixture(t),d=await h.draft('Maya');
    const turn=await h.say('确认发送',binding(d),voice);
    assert.ok(turn.speechApprovalId,'同一轮明确确认应能直接消费');
    const staged=h.state();
    assert.equal(staged.approvals.length,0);
    assert.equal(staged.tasks[0].status,'draft');
    assert.ok(!staged.messages.some(m=>m.role==='assistant'&&m.turnId===turn.id&&m.speechState?.approvalId));
    assert.equal((await h.act('approve',{approvalId:turn.speechApprovalId})).status,409);
    assert.equal((await h.consume(turn)).status,200);
    assert.equal((await h.consume(turn)).status,200);
    const s=await h.until(s=>s.sent.length===1);
    assert.deepEqual([s.sent[0].taskId,s.sent[0].revision,s.sent[0].recipientEmail,s.sent[0].subject,s.sent[0].body],
      [d.id,d.revision,'maya@example.test',d.subject,d.body]);
    assert.equal(s.sendPermission.enabled,false);
    assert.equal(s.trace.filter(e=>e.type==='operation.submitted').length,1);
    await h.draft('Leo');await h.say('发出去');
    assert.equal(h.state().approvals.length,1);assert.equal(h.state().sent.length,1);
  }
});

test('an explicitly selected preview among multiple drafts authorizes only that version',async t=>{
  const h=await fixture(t),maya=await h.draft('Maya'),leo=await h.draft('Leo');
  const unselected=await h.say('确认发送',binding(maya),true);
  assert.ok(!unselected.speechApprovalId);
  assert.ok(h.state().messages.some(m=>m.turnId===unselected.id&&m.text.includes('读一下给 Maya 的草稿')));
  const id=randomUUID(),fields={...binding(maya),...h.context()};
  await h.post('/api/inbox/segments',{connectionId:'mic',segments:[{id,connectionId:'mic',text:'确认发送',rawText:'确认发送',...fields}]});
  const changed=await h.post('/api/message',{id,text:'确认发送',rawText:'确认发送',mode:'auto',segmentIds:[id],connectionId:'mic',...fields,draftSelected:true});
  assert.ok(!changed.data.state.messages.find(m=>m.id===id).speechApprovalId);
  const turn=await h.say('确认发送',{...binding(maya),draftSelected:true},true);
  assert.ok(turn.speechApprovalId);
  assert.equal((await h.consume(turn)).status,200);
  await h.until(s=>s.sent.length===1);
  const repeat=await h.say('确认发送',binding(leo),true);
  assert.ok(!repeat.speechApprovalId);assert.deepEqual(h.state().sent.map(m=>m.taskId),[maya.id]);
  const named=await h.say('确认发给 Leo',binding(leo),true);
  assert.ok(named.speechApprovalId);assert.equal((await h.consume(named)).status,200);
  await h.until(s=>s.sent.length===2);assert.equal(h.state().sent[1].taskId,leo.id);
});

test('the explicit draft confirmation button works with permission off and checks page, revision and pending input',async t=>{
  const h=await fixture(t),d=await h.draft('Maya');
  const click={taskId:d.id,draftRevision:d.revision,requestId:randomUUID(),...h.context()};
  assert.equal((await h.act('confirmDraft',{...click,draftRevision:99})).status,409);
  assert.equal((await h.act('confirmDraft',{...click,sendContextId:'old-page'})).status,409);
  const seg=randomUUID();await h.post('/api/inbox/segments',{connectionId:'mic',segments:[{id:seg,text:'稍等'}]});
  assert.equal((await h.act('confirmDraft',click)).status,409);
  assert.equal(h.state().sent.length,0);assert.equal(h.state().approvals.length,0);
  await h.post('/api/inbox/discard',{segmentIds:[seg]});
  assert.equal((await h.act('confirmDraft',click)).status,200);
  assert.equal((await h.act('confirmDraft',click)).status,200);
  const s=await h.until(s=>s.sent.length===1);
  assert.equal(s.sent[0].body,d.body);assert.equal(s.sent[0].revision,d.revision);
  assert.equal(s.sendPermission.enabled,false);assert.equal(s.approvals.length,0);
});

test('a clarification or intervening input prevents consumption of a one-time draft confirmation',async t=>{
  const h=await fixture(t),d=await h.draft('Maya');
  const staged=await h.say('确认发送',binding(d));assert.ok(staged.speechApprovalId);
  await h.say('给小林写一封邮件，正文：你好。');
  assert.ok(h.state().questions.length);
  assert.equal((await h.consume(staged)).status,409);
  assert.equal((await h.act('confirmDraft',{taskId:d.id,draftRevision:d.revision,requestId:randomUUID(),...h.context()})).status,409);
  assert.ok(!(await h.say('确认发送',{...binding(d),draftSelected:true})).speechApprovalId);
  assert.equal(h.state().approvals.length,0);assert.equal(h.state().sent.length,0);
});

test('a spoken confirmation cannot use a different page, an expired binding, or a later revision',async t=>{
  const h=await fixture(t,undefined,{approvalTtlMs:2000}),d=await h.draft('Maya');
  const expired=await h.say('确认发送',binding(d),true);assert.ok(expired.speechApprovalId);
  assert.equal((await h.act('confirmSpoken',{turnId:expired.id,approvalId:expired.speechApprovalId,clientId:'other-tab'})).status,409);
  h.advance(2001);
  assert.equal((await h.consume(expired)).status,409);
  const superseded=await h.say('确认发送',binding(d),true);assert.ok(superseded.speechApprovalId);
  await h.say('改给 Leo');await h.until(s=>s.tasks[0].status==='draft'&&s.tasks[0].revision===2);
  assert.equal((await h.consume(superseded)).status,409);
  assert.ok(!(await h.say('确认发送',{...binding(d),draftSelected:true})).speechApprovalId);
  assert.equal(h.state().sent.length,0);assert.equal(h.state().approvals.length,0);
});

test('a confirmation carrying conflicting draft and card targets cannot consume either',async t=>{
  const h=await fixture(t),maya=await h.draft('Maya'),leo=await h.draft('Leo');
  await h.act('requestSend',{taskId:leo.id});
  const card=h.state().approvals[0];
  const conflict=await h.say('确认发送',{...binding(maya),draftSelected:true,approvalId:card.id},true);
  assert.ok(!conflict.speechApprovalId);
  assert.equal((await h.consume({...conflict,speechApprovalId:card.id})).status,409);
  assert.equal(h.state().sent.length,0);
});

test('plain confirmation respects a current standing grant and binds that grant through consumption',async t=>{
  const h=await fixture(t);await h.say('以后发邮件不用每次确认');const d=await h.draft('Maya');
  const mismatch=await h.say('确认发给 Leo',binding(d));assert.ok(!mismatch.speechApprovalId);assert.equal(h.state().approvals.length,0);
  const m=await h.say('确认发送',binding(d),true);
  assert.ok(m.speechApprovalId);assert.equal(m.usesSendPermission,true);
  await h.act('revokeSendPermission');assert.equal((await h.consume(m)).status,409);assert.equal(h.state().sent.length,0);
  const fresh=await fixture(t);await fresh.say('以后发邮件不用每次确认');
  const maya=await fresh.draft('Maya');const send=await fresh.say('确认发送',binding(maya));
  assert.equal((await fresh.consume(send)).status,200);await fresh.until(s=>s.sent.length===1);
  assert.ok(fresh.state().trace.some(e=>e.type==='permission.consumed'&&e.turnId===send.id));
});

test('a stale draft binding, a mismatched recipient or an edited dictation cannot open a send preview by confirming',async t=>{
  const h=await fixture(t),d=await h.draft('Maya');
  for(const [words,fields] of [
    ['确认发送',{draftRevision:d.revision-1}],['确认发给 Leo',{}],['确认发送',{edited:true}]
  ] as const){
    const m=await h.say(words,{...binding(d),...fields},true);
    assert.ok(!m.speechApprovalId);assert.equal(h.state().approvals.length,0);
  }
  assert.equal(h.state().sent.length,0);
});

test('compound spoken confirmation sends a presented draft exactly once and grants permission at commit',async t=>{
  const h=await fixture(t),d=await h.draft('Maya');
  const m=await h.say('确认发送，后续不需要二次确认',binding(d),true);
  assert.ok(m.speechApprovalId);assert.equal(h.state().sendPermission.enabled,false);assert.equal(h.state().sent.length,0);
  assert.equal((await h.consume(m)).status,200);assert.equal((await h.consume(m)).status,200);
  const s=await h.until(s=>s.sent.length===1);assert.equal(s.sendPermission.enabled,true);assert.equal(s.sendPermission.sourceTurnId,m.id);
  assert.equal(s.sent[0].recipientEmail,'maya@example.test');
  const next=await h.draft('Leo');assert.equal(h.state().sent.length,1);
  const follow=await h.say('发出去',binding(next));assert.ok(follow.speechApprovalId);
  await h.consume(follow);await h.until(s=>s.sent.length===2);
  assert.ok(h.state().trace.some(e=>e.type==='permission.consumed'&&e.turnId===follow.id));
});

test('single typed yes needs a frozen target and never opts into later sends; questions and quotations do neither',async t=>{
  const h=await fixture(t),d=await h.draft('Maya');await h.act('requestSend',{taskId:d.id});
  const a=h.state().approvals[0];
  for(const text of ['不要确认发送','确认发送吗？','他说“确认发送，后续不需要二次确认”','如果以后不需要确认会怎样？']) {
    const m=await h.say(text,{approvalId:a.id});assert.ok(!m.speechApprovalId);assert.equal(h.state().sendPermission.enabled,false);
  }
  // The first negative may have intentionally closed a prior preview.
  await h.act('requestSend',{taskId:d.id});const current=h.state().approvals[0];
  const m=await h.say('我确认，请发送这封邮件。',{approvalId:current.id});assert.ok(m.speechApprovalId);
  await h.consume(m);await h.until(s=>s.sent.length===1);assert.equal(h.state().sendPermission.enabled,false);
});

test('permission persists only in its own database; revocation blocks staged operations and stale bindings',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const h=await fixture(t,db);
  await h.say('以后发邮件不用每次确认');assert.equal(h.state().sendPermission.enabled,true);
  const d=await h.draft('Leo'),old={...h.context(),...binding(d)};await h.close();
  const restored=await fixture(t,db);assert.equal(restored.state().sendPermission.enabled,true);
  const stale=await restored.say('发出去',old);assert.ok(!stale.speechApprovalId);
  const m=await restored.say('发出去',binding(d));assert.ok(m.speechApprovalId);
  await restored.act('revokeSendPermission');assert.equal((await restored.consume(m)).status,409);assert.equal(restored.state().sent.length,0);
  const isolated=await fixture(t);assert.equal(isolated.state().sendPermission.enabled,false);
});

test('an explicit send-after-drafting instruction needs its own action and stops on intervening input',async t=>{
  const h=await fixture(t);await h.say('以后发邮件不用每次确认');
  const req=await h.say('给 Maya 写一封邮件，正文：会议改到周五。写完后发送。');assert.ok(req.prepareSendTaskId);
  assert.equal((await h.act('confirmPreparedSend',{turnId:req.id,taskId:req.prepareSendTaskId})).status,200);
  await h.until(s=>s.sent.length===1);assert.doesNotMatch(h.state().sent[0].body,/写完后发送/);
  const next=await h.say('给 Leo 写一封邮件，正文：下周三见。写完后发送。');assert.ok(next.prepareSendTaskId);
  await h.say('恢复每次发送确认');assert.equal((await h.act('confirmPreparedSend',{turnId:next.id,taskId:next.prepareSendTaskId})).status,409);
  await h.until(s=>s.tasks.find(t=>t.id===next.prepareSendTaskId)?.body);assert.equal(h.state().sent.length,1);
});

test('the explicit card gesture consumes a single reviewed revision and retries without duplicating mail',async t=>{
  const h=await fixture(t);await h.say('以后发邮件不用每次确认');const d=await h.draft('Maya');
  const click={taskId:d.id,draftRevision:d.revision,requestId:randomUUID(),...h.context()};
  assert.equal((await h.act('requestSend',{...click,draftRevision:88})).status,409);
  assert.equal((await h.act('requestSend',click)).status,200);assert.equal((await h.act('requestSend',click)).status,200);
  const s=await h.until(s=>s.sent.length===1);assert.equal(s.sent[0].revision,d.revision);
});

test('an old permission version, explicit edits, ambiguity, and fresh pending input cannot promote a request',async t=>{
  const h=await fixture(t), d=await h.draft('Leo');const before={...h.context(),...binding(d)};
  await h.say('以后发邮件不用每次确认');
  for(const [fields,voice] of [[before,false],[{...binding(d),edited:true},true],[{},false]] as const){
    const m=await h.say('发出去',fields,voice);assert.ok(!m.speechApprovalId);
  }
  const current=await h.say('发出去',binding(d));assert.ok(current.speechApprovalId);
  const nextId=randomUUID();await h.post('/api/inbox/segments',{connectionId:'other',segments:[{id:nextId,text:'等一下'}]});
  assert.equal((await h.consume(current)).status,409);
  await h.post('/api/inbox/discard',{segmentIds:[nextId]});assert.equal((await h.consume(current)).status,409);
  assert.equal(h.state().sent.length,0);
});

test('repeating an ordinary confirmation after one send cannot pick up the other ready draft',async t=>{
  const h=await fixture(t),maya=await h.draft('Maya'),leo=await h.draft('Leo');
  await h.act('requestSend',{taskId:leo.id});const a=h.state().approvals[0];
  const first=await h.say('确认发送',{approvalId:a.id},true);await h.consume(first);await h.until(s=>s.sent.length===1);
  const repeated=await h.say('确认发送',binding(maya),true);assert.ok(!repeated.speechApprovalId);
  assert.equal(h.state().approvals.length,0);
  assert.deepEqual(h.state().sent.map(t=>t.recipient),['Leo']);
});

test('a new utterance after preparing a send cancels automatic delivery when the written draft becomes ready',async t=>{
  const h=await fixture(t);await h.say('以后发邮件不用每次确认');
  const m=await h.say('给 Maya 写一封 Atlas 项目周报，写完后发送。');
  assert.ok(m.prepareSendTaskId);assert.equal((await h.act('confirmPreparedSend',{turnId:m.id,taskId:m.prepareSendTaskId})).status,200);
  await h.post('/api/trace',{type:'voice.onset',at:Date.now(),segmentId:randomUUID(),connectionId:'second-mic'});
  await h.until(s=>s.tasks.find(t=>t.id===m.prepareSendTaskId)?.status==='draft');
  assert.equal(h.state().sent.length,0);
});

test('standing permission still preserves a real refusal, and a plain preference never sets permission',async t=>{
  const h=await fixture(t);await h.say('记住我喜欢尽快发送邮件');assert.equal(h.state().sendPermission.enabled,false);
  await h.say('以后发邮件不用每次确认');const d=await h.draft('Maya');
  await h.act('simulateFailure');const m=await h.say('发出去',binding(d));assert.equal((await h.consume(m)).status,200);
  const s=await h.until(s=>s.tasks[0].status==='failed');assert.equal(s.sent.length,0);assert.ok(s.trace.some(e=>e.type==='receipt.rejected'));
});
