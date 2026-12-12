import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {createEngine} from '../server/engine.ts';

function fixture(t:any){
  const db=new DatabaseSync(':memory:');
  let engine=createEngine({db,delayMs:1});
  t.after(()=>{engine.close();db.close();});
  const state=()=>engine.snapshot();
  const say=(text:string,fields:any={})=>engine.submit({id:randomUUID(),text,...fields});
  const voice=(text:string,fields:any={})=>say(text,{rawText:text,segmentIds:[randomUUID()],mode:'auto',connectionId:'mic',...fields});
  async function settled(){
    for(let i=0;i<100 && state().tasks.some(t=>['queued','working'].includes(t.status));i++)await wait(5);
    return state();
  }
  return {state,say,voice,settled,action:(input:any)=>engine.act(input),restart(){engine.close();engine=createEngine({db,delayMs:1});}};
}

test('unbound speech answers the only contact question with a new address and records the source answer',async t=>{
  const h=fixture(t);await h.say('给小林写一封 Atlas 项目周报');
  const q=h.state().questions[0];
  assert.match(h.state().messages.at(-1)!.text,/其他|自己的答案/);
  await h.voice('都不是，我要给 alice@example.test');
  const s=await h.settled();
  assert.equal(s.questions.length,0);assert.equal(s.tasks[0].recipientEmail,'alice@example.test');
  assert.equal(s.sent.length,0);assert.equal(s.approvals.length,0);
  const m=s.memories.find(m=>m.questionId===q.id)!;
  assert.equal(m.originalAnswer,'都不是，我要给 alice@example.test');assert.equal(m.answerSource,'voice');
  assert.ok(m.sourceTurnId && m.questionText===q.text && m.selectedId==='alice@example.test');
});

test('free answer on a recipient card prepares a frozen preview and a stale card cannot be used again',async t=>{
  const h=fixture(t);await h.say('写一封 Atlas 项目周报');
  const draft=(await h.settled()).tasks[0];await h.action({type:'requestSend',taskId:draft.id});
  const q=h.state().questions[0];
  const answer={questionId:q.id,answerMode:'custom'};
  await h.say('其他',answer);assert.equal(h.state().questions[0].id,q.id);
  await h.say('收件人是 bob@example.test',answer);
  const s=await h.settled();assert.equal(s.approvals[0].recipientEmail,'bob@example.test');assert.equal(s.sent.length,0);
  await h.say('确认发送',{...answer});assert.equal(h.state().sent.length,0);assert.equal(h.state().approvals[0].id,s.approvals[0].id);
  h.restart();await h.say('给 charlie@example.test',answer);
  assert.equal(h.state().tasks[0].recipientEmail,'bob@example.test');
  assert.match(h.state().messages.at(-1)!.text,/失效|处理/);
});

test('an unknown recipient for an ambiguous target requires choosing an existing draft or starting a new one',async t=>{
  const h=fixture(t);await h.say('给 Maya 写一封 Atlas 项目周报');await h.say('给 Leo 写一封 Atlas 项目邀请邮件');await h.settled();
  await h.say('Maya 和 Leo 的两封邮件都准备好了吗？'); await h.say('发出去');
  const q=h.state().questions[0];const before=h.state().tasks.map(t=>[t.id,t.revision,t.recipientEmail]);
  await h.say('都不是，给 alice@example.test',{questionId:q.id,answerMode:'custom'});
  const next=h.state().questions[0];assert.notEqual(next.id,q.id);assert.ok(next.choices.some(c=>c.label.includes('新建')));
  assert.deepEqual(h.state().tasks.map(t=>[t.id,t.revision,t.recipientEmail]),before);assert.equal(h.state().approvals.length,0);
  await h.say('第一项',{questionId:q.id});assert.equal(h.state().questions[0].id,next.id);
  const index=next.choices.findIndex(c=>c.label.includes('Maya'));
  await h.voice('第'+(index+1)+'项');
  const s=await h.settled();assert.equal(s.tasks.length,2);assert.equal(s.tasks[0].recipientEmail,'alice@example.test');
  assert.equal(s.tasks[1].recipientEmail,'leo@example.test');assert.equal(s.approvals[0].recipientEmail,'alice@example.test');assert.equal(s.sent.length,0);
});

test('unbound answers with multiple open questions ask which one, while unrelated instructions still run',async t=>{
  const h=fixture(t);await h.say('给小林写一封 Atlas 项目周报');await h.say('给小林写一封 Atlas 项目邀请邮件');
  const qs=h.state().questions;await h.voice('都不是，给 alice@example.test');
  assert.equal(h.state().questions.length,2);assert.equal(h.state().tasks.length,0);
  assert.equal(h.state().messages.at(-1)!.speechState.cardChoices.length,2);
  await h.say('给 Maya 写一封 Atlas 项目复盘邮件');await h.settled();assert.equal(h.state().tasks[0].recipient,'Maya');assert.equal(h.state().questions.length,2);
  await h.say('你好');assert.match(h.state().messages.at(-1)!.text,/邮件/);
  await h.voice('第二项',{questionId:qs[0].id});assert.equal(h.state().questions.length,1);
  await h.voice('第一项');const result=await h.settled();assert.equal(result.questions.length,0);assert.equal(result.tasks.length,3);
});

test('accepts Chinese and English spoken email separators only for a complete unambiguous address',async t=>{
  const h=fixture(t);
  for(const [spoken,email] of [['alice 艾特 example 点 test','alice@example.test'],['bob at example dot test','bob@example.test']]){
    await h.say('给小林写一封 Atlas 项目周报');const q=h.state().questions[0];
    await h.voice('都不是，我要给 Alice');assert.equal(h.state().questions[0].id,q.id);
    await h.voice('都不是，给 '+spoken);
    const s=await h.settled();assert.equal(s.tasks.at(-1)!.recipientEmail,email);
    const answer=s.memories.find(m=>m.questionId===q.id)!;
    assert.match(answer.originalAnswer,/艾特| at /);assert.equal(answer.selectedId,email);
    assert.ok(s.messages.some(m=>m.role==='assistant'&&m.text.includes(email)));
  }
});

test('unknown source descriptions keep the original question open and can be narrowed by subject',async t=>{
  const h=fixture(t);await h.say('给 Leo 写一封 Atlas 项目周报');await h.settled();
  await h.say('给 Leo 写一封 Atlas 项目复盘邮件');await h.settled();
  await h.say('给 Maya 写一封 Atlas 项目周报');const before=await h.settled();
  await h.say('把给 Leo 那封里的延期风险加进去');const q=h.state().questions.find(q=>q.kind==='source')!;
  await h.say('都不是，预算说明书',{questionId:q.id,answerMode:'custom'});assert.ok(h.state().questions.find(s=>s.id===q.id));
  await h.say('是项目复盘那封',{questionId:q.id,answerMode:'custom'});
  const after=await h.settled();assert.equal(after.questions.length,0);
  assert.equal(after.tasks[2].revision,before.tasks[2].revision+1);assert.equal(after.tasks[2].sourceRefs.at(-1).id,before.tasks[1].id);
});

test('free content answers and option prompts preserve task scope without treating other commands as facts',async t=>{
  const h=fixture(t);await h.say('给 Maya 写一封邮件');const q=h.state().questions.find(q=>q.kind==='content')!;
  const provide=q.choices.findIndex(c=>c.id==='provide-content')+1;
  await h.say('第'+provide+'项',{questionId:q.id});assert.ok(h.state().questions.find(s=>s.id===q.id));
  await h.voice('请帮我转账');assert.ok(h.state().questions.find(s=>s.id===q.id));assert.match(h.state().messages.at(-1)!.text,/不能|无法|不支持/);
  await h.say('今天天气怎么样');assert.ok(h.state().questions.find(s=>s.id===q.id));
  await h.voice('会议改到周五下午三点');const s=await h.settled();
  assert.match(s.tasks[0].body,/周五下午三点/);assert.doesNotMatch(s.tasks[0].body,/转账|登录改版/);
  assert.equal(s.sent.length,0);
});

test('a content response with two open questions needs a target and mail about transferring stays a draft',async t=>{
  const h=fixture(t);await h.say('给 Maya 写一封邮件');await h.say('给 Leo 写一封邮件');
  const qs=h.state().questions.filter(q=>q.kind==='content');assert.equal(qs.length,2);
  await h.voice('会议改到周五下午三点');assert.equal(h.state().questions.length,2);
  assert.equal(h.state().messages.at(-1)!.speechState.cardChoices.length,2);
  await h.say('请通知对方转账',{questionId:qs[0].id,answerMode:'custom'});
  const s=await h.settled();assert.deepEqual(s.questions.map(q=>q.id),[qs[1].id]);
  assert.match(s.tasks[0].body,/转账/);assert.equal(s.sent.length,0);assert.equal(s.approvals.length,0);
});

test('a different task introduced as 其他事情 stays independent of the pending clarification',async t=>{
  const h=fixture(t);await h.say('给小林写一封 Atlas 项目周报');
  const q=h.state().questions[0];await h.say('其他事情，帮我给 Maya 写一封 Atlas 项目周报');
  assert.equal(h.state().questions[0].id,q.id);assert.equal((await h.settled()).tasks[0].recipient,'Maya');
});

test('mentioning a listed name in an unrelated question leaves it open for an actual answer',async t=>{
  const h=fixture(t);await h.say('给小林写一封 Atlas 项目周报');const q=h.state().questions[0];
  await h.say('小林喜欢什么运动？');const s=h.state();
  assert.equal(s.questions[0].id,q.id);assert.equal(s.tasks.length,0);
  assert.ok(!s.messages.at(-1)!.questionId);
});
