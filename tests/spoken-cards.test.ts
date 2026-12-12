import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import {createEngine} from '../server/engine.ts';
import {createDemoHttp} from '../server/http.ts';
import {createInbox} from '../server/inbox.ts';

async function fixture(t:any){
  const db=new DatabaseSync(':memory:');
  let now=Date.now();
  const engine=createEngine({db,now:()=>now,delayMs:1});
  const inbox=createInbox(db);
  const http=createDemoHttp({engine,inbox,handleVoice:async()=>false});
  await new Promise<void>(ok=>http.server.listen(0,'127.0.0.1',ok));
  t.after(async()=>{await http.close();engine.close();db.close();});
  const base='http://127.0.0.1:'+(http.server.address() as any).port;
  const post=(url:string,body:any)=>fetch(base+url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({clientId:'page',...body})});
  const state=()=>engine.snapshot();
  async function page(clientId:string){
    const controller=new AbortController();
    await fetch(base+'/api/events?clientId='+clientId,{signal:controller.signal});
    t.after(()=>controller.abort());
    return ()=>controller.abort();
  }
  const pageState=async(clientId:string)=>(await fetch(base+'/api/state?clientId='+clientId)).json();
  const typed=(text:string)=>engine.submit({id:randomUUID(),text});
  async function card(name:string,clientId?:string){
    await typed('另外给 '+name+' 写一封项目周报，请使用示例项目资料');
    for(let i=0;i<150&&!state().tasks.find(x=>x.recipient===name && x.status==='draft');i++)await sleep(4);
    await post('/api/action',{type:'requestSend',taskId:state().tasks.find(x=>x.recipient===name)!.id,clientId});
    return state().approvals.find(a=>a.recipient===name)!;
  }
  async function voice(rawText:string,context:any={},override:any={}) {
    const id=randomUUID(),segment={id,text:rawText,rawText,connectionId:'mic',...context};
    await post('/api/inbox/segments',{connectionId:'mic',segments:[segment]});
    const response=await post('/api/message',{id,text:rawText,rawText,mode:'auto',connectionId:'mic',segmentIds:[id],segments:[segment],...context,...override});
    assert.equal(response.status,200);
    return (await response.json()).state.messages.find((m:any)=>m.id===id);
  }
  const confirm=(turnId:string,approvalId:string)=>post('/api/action',{type:'confirmSpoken',turnId,approvalId});
  return {engine,card,voice,typed,post,state,page,pageState,confirm,expire:()=>{now+=360000;}};
}

test('closing a reader tab preserves the requesting tab’s preview, send context and staged confirmation', async t=>{
  const h=await fixture(t);
  await h.page('page');
  const closeReader=await h.page('reader');
  const a=await h.card('Leo','page');
  const state=await h.pageState('page');
  const turn=await h.voice('确认发送',{approvalId:a.id,sendContextId:state.sendContextId});
  assert.equal(turn.speechApprovalId,a.id);
  closeReader();
  for(let i=0;i<2;i++)await h.post('/api/disconnect',{clientId:'reader',leaving:true});
  const after=await h.pageState('page');
  assert.equal(after.sendContextId,state.sendContextId);
  assert.equal(after.approvals[0]?.id,a.id);
  assert.equal((await h.confirm(turn.id,a.id)).status,200);
  assert.equal((await h.confirm(turn.id,a.id)).status,200);
  await sleep(20);
  assert.equal(h.state().sent.length,1);
});

test('hanging up rotates only the caller’s send context, closing the last page clears remaining previews',async t=>{
  const h=await fixture(t);
  const leaveOwner=await h.page('page'),leaveReader=await h.page('reader');
  const original=await h.card('Maya');
  await h.post('/api/action',{type:'dismissApproval',approvalId:original.id});
  const requested=await h.post('/api/message',{id:randomUUID(),mode:'typed',text:'发给 Maya'});
  const {state}=await requested.json(),a=state.approvals[0];
  const reader=await h.pageState('reader');
  await h.post('/api/disconnect',{});
  assert.ok(!h.state().approvals.length);
  assert.notEqual((await h.pageState('page')).sendContextId,state.sendContextId);
  assert.equal((await h.pageState('reader')).sendContextId,reader.sendContextId);
  assert.equal((await h.post('/api/action',{type:'approve',approvalId:a.id})).status,409);
  const orphan=await h.card('Leo');
  leaveOwner();await h.post('/api/disconnect',{leaving:true});
  assert.ok(h.state().approvals.some(x=>x.id===orphan.id));
  leaveReader();await h.post('/api/disconnect',{clientId:'reader',leaving:true});
  assert.ok(!h.state().approvals.length);
});

test('a confirmation from a different page expires on its own hangup and cannot replay against the live preview',async t=>{
  const h=await fixture(t);
  await h.page('page');await h.page('reader');
  const card=await h.card('Maya','page'),{sendContextId}=await h.pageState('reader');
  const fromReader={clientId:'reader',sendContextId};
  const id=randomUUID();
  const response=await h.post('/api/message',{...fromReader,id,text:'确认发送',mode:'typed',approvalId:card.id});
  assert.equal((await response.json()).state.messages.find((m:any)=>m.id===id).speechApprovalId,card.id);
  await h.post('/api/disconnect',fromReader);
  const fresh=(await h.pageState('reader')).sendContextId;
  assert.notEqual(fresh,sendContextId);
  await h.post('/api/disconnect',fromReader);
  assert.equal((await h.pageState('reader')).sendContextId,fresh);
  assert.equal(h.state().approvals[0]?.id,card.id);
  assert.equal((await h.post('/api/action',{clientId:'reader',turnId:id,type:'confirmSpoken',approvalId:card.id})).status,409);
  const staleId=randomUUID();
  const stale=await h.post('/api/message',{...fromReader,id:staleId,text:'确认发送',mode:'typed',approvalId:card.id});
  assert.ok(!(await stale.json()).state.messages.find((m:any)=>m.id===staleId).speechApprovalId);
  assert.equal(h.state().sent.length,0);
});

test('spoken confirmation is bound to the full spoken preview and commits at most one matching delivery',async t=>{
  const app=await fixture(t), a=await app.card('Maya'), b=await app.card('Leo');
  const read=await app.voice('读一下给 Leo 的发送预览');
  const preview=app.state().messages.find(m=>m.turnId===read.id && m.role==='assistant')!;
  assert.equal(preview.speechState.approvalId,b.id);
  for(const part of [b.recipientEmail,b.subject,'1',b.body,'确认发送','取消发送'])assert.ok(preview.text.includes(part));
  const grant=await app.voice('确认发送。',{approvalId:b.id});
  assert.equal(grant.speechApprovalId,b.id);
  assert.equal(app.state().sent.length,0);
  assert.equal((await app.confirm(grant.id,a.id)).status,409);
  assert.equal((await app.confirm(grant.id,b.id)).status,200);
  assert.equal((await app.confirm(grant.id,b.id)).status,200);
  await sleep(20);
  assert.deepEqual(app.state().sent.map(m=>m.recipientEmail),[b.recipientEmail]);
});

test('a speech grant needs original, unedited affirmative audio for the same frozen card',async t=>{
  const app=await fixture(t), a=await app.card('Maya');
  for(const [raw,context,over] of [
    ['好',{approvalId:a.id},{}],['发出去',{approvalId:a.id},{}],['确认发送？',{approvalId:a.id},{}],
    ['我要修改正文',{approvalId:a.id},{text:'确认发送',rawText:'确认发送'}],['确认发送',{}, {approvalId:a.id}],
    ['确认发送',{approvalId:a.id,edited:true},{}],['确认发送',{approvalId:a.id,captureRawText:'确认发送，可是先别发'},{}]
  ] as const){
    const m=await app.voice(raw,context,over);
    assert.ok(!m.speechApprovalId);
    assert.equal((await app.confirm(m.id,a.id)).status,409);
  }
  assert.equal(app.state().sent.length,0);
});

test('a blocked, expired, changed or disconnected preview cannot later consume the old spoken grant',async t=>{
  const app=await fixture(t), a=await app.card('Maya');
  const grant=await app.voice('确认发送',{approvalId:a.id});
  await app.post('/api/guard',{active:true,sequence:1});
  assert.equal((await app.confirm(grant.id,a.id)).status,409);
  await app.post('/api/guard',{active:false,sequence:2});
  assert.equal((await app.confirm(grant.id,a.id)).status,409);
  const fresh=await app.voice('确认发送邮件',{approvalId:a.id});
  await app.voice('改给 Leo',{approvalId:a.id});
  assert.equal((await app.confirm(fresh.id,a.id)).status,409);
  const b=await app.card('Maya'), second=await app.voice('确认发送',{approvalId:b.id});
  app.expire();assert.equal((await app.confirm(second.id,b.id)).status,409);
  await app.engine.act({type:'requestSend',taskId:b.taskId});
  const c=app.state().approvals.at(-1)!, last=await app.voice('确认发送',{approvalId:c.id});
  await app.engine.disconnect('page');
  assert.equal((await app.confirm(last.id,c.id)).status,409);
  assert.equal(app.state().sent.length,0);
});

test('reads a numbered directory, reopens the chosen question and resolves its spoken option',async t=>{
  const app=await fixture(t);
  await app.typed('给小林写一封项目周报，请使用示例项目资料');await app.typed('给小林写一封会议邀请邮件，正文写：邀请你周五参加评审。');
  assert.equal(app.state().questions.length,2);
  const list=await app.voice('有哪些待确认？');
  const index=app.state().messages.find(m=>m.turnId===list.id && m.role==='assistant')!;
  assert.deepEqual(index.speechState.cardChoices.map((x:any)=>x.questionId),app.state().questions.map(q=>q.id));
  const read=await app.voice('读第二项',{cardChoices:index.speechState.cardChoices});
  const prompt=app.state().messages.find(m=>m.turnId===read.id && m.role==='assistant')!;
  const question=app.state().questions[1];
  assert.equal(prompt.speechState.questionId,question.id);
  assert.ok(prompt.text.includes('2')&&prompt.text.includes(question.choices[1].label));
  await app.voice('第二项',{questionId:question.id});
  assert.deepEqual(app.state().questions.map(q=>q.id),[index.speechState.cardChoices[0].questionId]);
});

test('a new speech onset voids an unused grant even if that input is subsequently discarded',async t=>{
  const app=await fixture(t), a=await app.card('Maya');
  const grant=await app.voice('确认发送',{approvalId:a.id});
  await app.post('/api/trace',{type:'voice.onset',at:Date.now(),segmentId:randomUUID(),connectionId:'another-mic'});
  assert.equal((await app.confirm(grant.id,a.id)).status,409);
  assert.equal(app.state().sent.length,0);
});

test('explicitly edited voice input routes the final text and never enables a spoken send',async t=>{
  const app=await fixture(t),a=await app.card('Maya');
  const changed=await app.voice('先别发',{approvalId:a.id,edited:true},{text:'改给 Leo'});
  assert.equal(changed.edited,true);
  assert.ok(!changed.speechApprovalId);
  assert.equal(app.state().tasks[0].recipient,'Leo');
});

test('declining a spoken card closes only that question or preview and reports stale replies',async t=>{
  const app=await fixture(t), card=await app.card('Maya');
  await app.typed('给小林写一封项目周报，请使用示例项目资料');
  const q=app.state().questions[0];
  await app.voice('取消这个问题',{questionId:q.id});
  assert.equal(app.state().questions.length,0);
  assert.equal(app.state().approvals[0].id,card.id);
  const old=await app.voice('第二项',{questionId:q.id});
  assert.match(app.state().messages.find(m=>m.turnId===old.id && m.role==='assistant')!.text,/失效/);
  await app.voice('取消发送',{approvalId:card.id});
  assert.equal(app.state().approvals.length,0);
  assert.equal(app.state().tasks[0].status,'draft');
  assert.equal(app.state().sent.length,0);
});

test('a short VAD pause inside the bound confirmation retains both words and never turns a question into consent', async()=>{
  const {authenticAffirmation}=await import('../server/spoken-cards.ts')
  const parts=['确认。','发送。'].map((rawText,i)=>({id:String(i),connectionId:'mic',approvalId:'a',text:rawText,rawText}))
  const message={approvalId:'a',connectionId:'mic',submitMode:'auto',segmentIds:['0','1'],segments:parts,text:'确认。 发送。',rawText:'确认。 发送。'}
  assert.equal(authenticAffirmation(message),true)
  assert.equal(authenticAffirmation({...message,cardContextMismatch:true}),false)
  assert.equal(authenticAffirmation({...message,rawText:'确认？发送。'}),false)
  assert.equal(authenticAffirmation({...message,rawText:'确认。不发送。'}),false)
  assert.equal(authenticAffirmation({...message,segments:[parts[0],{...parts[1],approvalId:'b'}]}),false)
})
