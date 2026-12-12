import test from 'node:test';
import assert from 'node:assert/strict';
import {createTurnQueue} from '../server/dispatch.ts';
import {DatabaseSync} from 'node:sqlite';
import {createEngine} from '../server/engine.ts';

test('an explicit stop goes ahead of ready unrelated work but cannot precede its own task creation',async()=>{
  const queue=createTurnQueue();const order:string[]=[];
  const add=(key:string|null,priority:number,name:string)=>queue.add({keys:key?[key]:null,priority},async()=>{order.push(name);});
  await Promise.all([add('Maya',3,'new Maya'),add('Leo',3,'new Leo'),add('Leo',0,'stop Leo'),add('Maya',2,'status Maya'),add('Ana',0,'stop Ana')]);
  assert.equal(order[0],'stop Ana');
  assert.ok(order.indexOf('new Leo')<order.indexOf('stop Leo'));
  assert.ok(order.indexOf('new Maya')<order.indexOf('status Maya'));
});
test('an unresolved reference keeps causal order across the global conversation',async()=>{
  const queue=createTurnQueue();const order:number[]=[];
  await Promise.all([[['Maya'],3],[null,1],[['Leo'],0]].map(([keys,priority],i)=>
    queue.add({keys,priority},async()=>{order.push(i);})));
  assert.deepEqual(order,[0,1,2]);
});

test('global Inbox promotes an independent progress question and keeps the last spoken focus',async(t)=>{
  const db=new DatabaseSync(':memory:');
  const engine=createEngine({db,delayMs:20});
  t.after(()=>{engine.close();db.close();});
  await engine.submit({id:'original',text:'请用项目资料，给 Leo 写一封周报'});
  const leo=engine.snapshot().tasks[0].id;
  await Promise.all([
    engine.submit({id:'second',text:'另外给 Maya 写一封邀请，正文：邀请你周五参加评审。'}),
    engine.submit({id:'third',text:'给 Leo 的那封做到哪了？'})
  ]);
  const state=engine.snapshot();
  const routed=state.trace.filter(e=>e.type==='turn.routed');
  assert.deepEqual(routed.slice(-2).map(e=>[e.turnId,e.inboxPriority]),[['third',2],['second',3]]);
  assert.equal(state.focusTaskId,leo);
});
