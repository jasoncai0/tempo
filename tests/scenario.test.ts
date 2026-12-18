import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createEngine} from '../server/engine.ts';
import {createDemoHttp} from '../server/http.ts';
import {createInbox} from '../server/inbox.ts';
import {createDecisionModel} from '../server/model.ts';

// Every run uses an isolated in-memory mailbox and the same HTTP routes as the page.
async function scenario(t:any, live=false){
  const db=new DatabaseSync(':memory:');
  const inbox=createInbox(db);
  let publish=()=>{};
  const engine=createEngine({db,emit:()=>publish(),decide:live?createDecisionModel():undefined,delayMs:live?350:120});
  const api=createDemoHttp({engine,inbox,handleVoice:async()=>false});
  publish=api.publish;
  await new Promise<void>(resolve=>api.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await api.close();engine.close();db.close();});
  const base='http://127.0.0.1:'+api.server.address().port;
  const state=async()=>await (await fetch(base+'/api/state')).json();
  async function post(path:string,body:object,expected=200){
    const res=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const data=await res.json();
    assert.equal(res.status,expected,path+' '+(data.error||''));
    return data;
  }
  const utter=(text:string,id=crypto.randomUUID())=>post('/api/message',{id,text,mode:'manual',clientId:'case'});
  const action=(type:string,fields:object={},expected=200)=>post('/api/action',{type,...fields,clientId:'case'},expected);
  async function until(predicate:(s:any)=>boolean){
    const limit=Date.now()+(live?100000:15000);
    do{const s=await state();if(predicate(s))return s;await delay(live?200:10);}while(Date.now()<limit);
    const s=await state();
    assert.fail('等待状态超时：'+JSON.stringify(s.tasks.map((x:any)=>[x.status,x.recipient,x.revision]))+' '+s.messages.at(-1)?.text);
  }
  await utter(live?'麻烦替我拟个简报，收件人 Maya。依据示例项目资料写，现在先留在草稿里。':'看看这周的示例项目资料，给 Maya 起草一封进展邮件。');
  let s=await until(s=>s.tasks.some((x:any)=>x.status==='working' && x.readCount>0 && x.readCount<x.totalSources));
  const taskId=s.tasks[0].id;
  await utter('手上的活到哪一步啦？','check-progress');
  s=await state();
  assert.match(s.messages.find((m:any)=>m.role==='assistant'&&m.turnId==='check-progress').text,/已读|资料|份/);
  await utter(live?'我换个主意，抬头换成 Leo，正文只留下可能延期的那一项。':'改给 Leo，只写风险');
  s=await until(s=>s.tasks[0].status==='draft');
  assert.equal(s.tasks.length,1);
  assert.equal(s.tasks[0].recipient,'Leo');
  assert.match(s.tasks[0].body,/两天/);
  assert.doesNotMatch(s.tasks[0].body,/登录改版/);
  assert.equal(s.sent.length,0);
  await action('requestSend',{taskId});
  let a=(await state()).approvals[0];
  await post('/api/inbox/segments',{connectionId:'capture',segments:[{id:'hold',sequence:4,text:'等一下'}]});
  await action('approve',{approvalId:a.id},409);
  await post('/api/inbox/discard',{segmentIds:['hold']});
  await action('approve',{approvalId:a.id});
  s=await until(s=>s.sent.length===1);
  assert.equal(s.sent[0].recipient,'Leo');assert.equal(s.sent[0].body,a.body);
  await utter('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。');
  s=await until(s=>s.tasks.length===2 && s.tasks[1].status==='draft');
  await action('requestSend',{taskId:s.tasks[1].id});
  a=(await state()).approvals[0];
  await action('simulateFailure');
  await action('approve',{approvalId:a.id});
  s=await until(s=>s.tasks.some((x:any)=>x.status==='failed'));
  assert.equal(s.sent.length,1);
  assert.match(s.messages.filter((m:any)=>m.role==='assistant').at(-1).text,/失败|拒绝|未发/);
  t.diagnostic('最终收件人 Leo，已发箱 1 封；第二次工具拒绝，已发箱无新增。');
}
test('原题两项必演：执行中改口只发送新版；明确失败据实报告',t=>scenario(t));
test('online model through full HTTP task lifecycle',{skip:process.env.VIKI_LIVE_MODEL!=='1',timeout:180000},t=>scenario(t,true));
