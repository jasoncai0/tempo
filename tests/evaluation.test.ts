import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {backup, DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {createEvaluation} from '../server/evaluation.ts';

async function fixture(t:TestContext, options:Partial<Parameters<typeof createEvaluation>[0]>={}) {
  const db=options.db??new DatabaseSync(':memory:');
  const evaluation=createEvaluation({db,liveAvailable:false,...options});
  const server=createServer(async(req,res)=>{
    try { await evaluation.handle(req,res,req.url!); }
    catch (error:any) { res.writeHead(error.status||500); res.end(JSON.stringify({error:error.message})); }
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    evaluation.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    if (!options.db) db.close();
  });
  const base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/eval';
  const get=async(path:string)=>(await fetch(base+path)).json();
  const start=(body:unknown)=>fetch(base+'/runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const {cases}=await get('/catalog');
  const ids=cases.map((c:{id:string})=>c.id) as string[];
  const read=async(id:string)=>(await get('/runs/'+id)).run;
  async function completed(id:string){
    for(let i=0;i<150;i++){
      const run=await read(id);
      if(run.status==='completed')return run;
      await delay(10);
    }
    assert.fail('run did not finish');
  }
  return {db, evaluation, base, ids, start, get, read, completed};
}

const evidence=[{kind:'message',label:'实际回复',text:'测试中的实际回答'}];
const check=(weight:number,passed:boolean,critical=false)=>({label:'检查项',weight,passed,critical,expected:'符合要求',actual:passed?'符合要求':'有偏差'});

test('retains rubric, gates critical failures, and averages selected cases including execution errors',async t=>{
  let n=0;
  const app=await fixture(t,{executeCase:async()=>{
    const checks=[[check(8,true),check(2,false)],[check(95,true),check(5,false,true)]][n++];
    if(!checks)throw new Error('场景执行失败');
    return {checks,evidence};
  }});
  const {ids}=app;
  const created=await app.start({mode:'baseline',caseIds:ids.slice(0,3)});
  assert.equal(created.status,202);
  const {run:initial}=await created.json();
  assert.equal(initial.total,3);
  assert.equal(initial.score,null);
  const run=await app.completed(initial.id);
  assert.deepEqual(run.results.map((r:any)=>[r.status,r.score]),[['passed',80],['failed',59],['error',0]]);
  assert.deepEqual(run.results[0].checks,[check(8,true),check(2,false)]);
  assert.deepEqual(run.results[1].evidence,evidence);
  assert.match(run.results[2].error,/场景执行失败/);
  assert.deepEqual([run.finished,run.passed,run.criticalFailures],[3,1,1]);
  assert.ok(Math.abs(run.score-139/3)<0.01);
  assert.ok(run.version && !Number.isNaN(Date.parse(run.endedAt)));
  const {runs}=await app.get('/runs');
  assert.equal(runs[0].score,run.score);
  assert.equal(runs[0].results,undefined);
});

test('retains the live model error even when the scenario recovers with its local fallback',async t=>{
  const app=await fixture(t,{liveAvailable:true,modelName:'test-model',createModel:()=>async()=>{throw new Error('模型服务返回 HTTP 429');},
    executeCase:async(_id,{decide})=>{
      try {await decide!({kind:'route',instructions:'分类',input:'你好'});}catch {}
      return {checks:[check(1,true)],evidence};
    }
  });
  const {run}=await (await app.start({mode:'live',caseIds:[app.ids[0]]})).json();
  const result=await app.completed(run.id);
  assert.equal(result.modelName,'test-model');
  assert.equal(result.score,0);
  assert.equal(result.results[0].status,'error');
  assert.deepEqual(result.results[0].checks,[check(1,true)]);
  assert.match(JSON.stringify(result.results[0].evidence),/429/);
  assert.match(result.results[0].error,/429/);
});

test('rejects invalid selections and overlapping runs, times out stuck cases, then accepts another run',async t=>{
  let enter:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  const app=await fixture(t,{caseTimeoutMs:150,executeCase:async()=>{enter();return new Promise(()=>{});}});
  const one=app.ids[0];
  for(const body of [{},{mode:'fake'},{mode:'baseline',caseIds:[]},{mode:'baseline',caseIds:['unknown']},{mode:'baseline',caseIds:[one,one]}]){
    assert.equal((await app.start(body)).status,400);
  }
  assert.equal((await app.start({mode:'live'})).status,409);
  const {run}=await (await app.start({mode:'baseline',caseIds:[one]})).json();
  await entered;
  assert.equal((await app.start({mode:'baseline',caseIds:[one]})).status,409);
  const finished=await app.completed(run.id);
  assert.match(finished.results[0].error,/超时/);
  assert.equal(finished.score,0);
  assert.equal((await app.start({mode:'baseline',caseIds:[one]})).status,202);
});

test('keeps completed evidence and leaves no numeric run score after shutdown and restart',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let enter:()=>void, count=0;
  const second=new Promise<void>(resolve=>{enter=resolve;});
  const app=await fixture(t,{db,executeCase:async()=>{
    if(++count===1)return {checks:[check(5,true)],evidence};
    enter();return new Promise(()=>{});
  }});
  const {run}=await (await app.start({mode:'baseline',caseIds:app.ids.slice(0,3)})).json();
  await second;
  // Save an on-disk copy at exactly the point where a process crash would leave the ledger.
  const directory=mkdtempSync(join(tmpdir(),'viki-evaluation-test-'));
  t.after(()=>rmSync(directory,{force:true,recursive:true}));
  const file=join(directory,'history.sqlite');
  await backup(db,file);
  const recoveredDb=new DatabaseSync(file);
  const deadPid=spawnSync(process.execPath,['-e','']).pid;
  recoveredDb.prepare('UPDATE eval_runs SET ownerPid=? WHERE id=?').run(deadPid,run.id);
  const next=await fixture(t,{db:recoveredDb});
  t.after(()=>recoveredDb.close());
  app.evaluation.close();
  assert.equal((await app.read(run.id)).status,'interrupted');
  const recovered=await next.read(run.id);
  assert.equal(recovered.status,'interrupted');
  assert.equal(recovered.score,null);
  assert.equal(recovered.finished,1);
  assert.deepEqual(recovered.results.map((r:any)=>r.status),['passed','interrupted','interrupted']);
  assert.deepEqual(recovered.results[0].evidence,evidence);
});
