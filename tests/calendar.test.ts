import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {createEngine} from '../server/engine.ts'
import {calendarPlanFromRoute, calendarQuestion, eventTimes} from '../server/calendar.ts'

function setup(t:TestContext){
  const db=new DatabaseSync(':memory:'),now=()=>Date.parse('2026-12-10T17:00:00Z') // Friday in Shanghai
  let engine=createEngine({db,now,delayMs:1})
  t.after(()=>{engine.close();db.close()})
  const say=(text:string,extra:any={})=>engine.submit({id:randomUUID(),text,...extra})
  return {say,state:()=>engine.snapshot(),choose:(q:any,id:string)=>engine.act({type:'choose',questionId:q.id,choiceId:id}),restart(){engine.close();engine=createEngine({db,now,delayMs:1})}}
}

test('a calendar tool call stores Shanghai instants once and its spoken receipt references the committed record',async t=>{
  const h=setup(t),raw='帮我把明天下午三点到四点的项目评审加到日历'
  await h.say(raw,{id:'create',segmentIds:['mic']});await h.say(raw,{id:'create',segmentIds:['mic']})
  const state=h.state();assert.equal(state.calendarEvents?.length,1)
  const [row]=state.calendarEvents
  assert.deepEqual([row.title,row.startAt,row.endAt,row.timeZone,row.turnId],['项目评审','2026-12-12T07:00:00.000Z','2026-12-12T08:00:00.000Z','Asia/Shanghai','create'])
  const reply=state.messages.at(-1)!,trace=state.trace.find(e=>e.type==='calendar.created')!
  assert.equal(reply.calendarEventId,row.id);assert.equal(trace.operationId,row.operationId);assert.equal(trace.calendarEventId,row.id)
  for(const part of ['项目评审','15:00','16:00'])assert.ok(reply.text.includes(part))
  h.restart();await h.say('明天有什么日程？');assert.match(h.state().messages.at(-1)!.text,/项目评审/)
  assert.equal(h.state().calendarEvents.length,1)
})

test('explicit absolute dates, next-week weekdays, specified durations and default thirty minutes resolve from engine time',async t=>{
  const h=setup(t)
  const cases=[['明天下午三点安排一个项目评审','项目评审','2026-12-12T07:00:00.000Z','2026-12-12T07:30:00.000Z'],
    ['帮我把下周一上午十点半的设计讨论加到日历，时长四十五分钟','设计讨论','2026-12-14T02:30:00.000Z','2026-12-14T03:15:00.000Z'],
    ['帮我把2027年1月3日 14:15 的原型走查加到日历，持续一个半小时','原型走查','2027-01-03T06:15:00.000Z','2027-01-03T07:45:00.000Z']]
  for(const [raw,title,startAt,endAt] of cases){await h.say(raw);const row=h.state().calendarEvents?.at(-1);assert.deepEqual([row?.title,row?.startAt,row?.endAt],[title,startAt,endAt]);if(raw===cases[0][0])assert.match(h.state().messages.at(-1)!.text,/默认.*30\s*分钟/)}
})

test('resumed free answers can supply date and range together; time of day is resolved by selecting a frozen option',async t=>{
  const h=setup(t);await h.say('帮我加个日程，标题是设计评审',{id:'original'})
  assert.equal(h.state().questions[0]?.kind,'calendar');h.restart()
  await h.say('后天上午十点到十一点',{segmentIds:['answer']});assert.equal(h.state().questions.length,0)
  let event=h.state().calendarEvents[0];assert.deepEqual([event.title,event.startAt,event.endAt],['设计评审','2026-12-13T02:00:00.000Z','2026-12-13T03:00:00.000Z'])
  await h.say('明天三点安排一个产品讨论');let q=h.state().questions[0];assert.equal(q.kind,'calendar');assert.equal(h.state().calendarEvents.length,1)
  const afternoon=q.choices.find(c=>c.label.includes('下午'))!;await h.choose(q,afternoon.id)
  event=h.state().calendarEvents.at(-1);assert.equal(event.startAt,'2026-12-12T07:00:00.000Z')
  await h.choose(q,afternoon.id);assert.equal(h.state().calendarEvents.length,2)
})

test('missing title, invalid dates, impossible clock and reversed range never silently add an event',async t=>{
  for(const raw of ['帮我把明天下午三点加到日历','帮我把2026年2月30日上午十点的讨论加到日历','帮我把明天25:30的讨论加到日历','帮我把明天下午四点到三点的讨论加到日历','帮我把明天下午三点的讨论加到日历，时长0分钟']){
    const h=setup(t);await h.say(raw);assert.equal(h.state().calendarEvents?.length,0,raw);assert.equal(h.state().questions[0]?.kind,'calendar',raw)
  }
})

test('mail content, quoted examples, negatives, hypothetical questions and date queries never add a calendar item',async t=>{
  const h=setup(t)
  for(const raw of ['帮我给 Maya 写封邮件，正文是明天下午三点安排一个项目评审','不要把明天下午三点的会议加到日历','“明天下午三点安排一个评审”是什么意思？','如果明天下午三点安排一个评审，会冲突吗？','明天有什么日程？'])await h.say(raw)
  assert.deepEqual(h.state().calendarEvents,[]);assert.deepEqual(h.state().sent,[]);assert.deepEqual(h.state().approvals,[])
})

test('a tentative time, reported availability or unrelated request cannot confirm a pending calendar addition',async t=>{
  const h=setup(t);await h.say('帮我把设计评审加到日历');const card=h.state().questions[0]
  for(const raw of ['不要明天下午三点','她说明天下午三点有空','明天下午三点安排评审会不会冲突','明天下午三点安排个讨论怎么样']){
    await h.say(raw);assert.deepEqual(h.state().calendarEvents,[],raw);assert.equal(h.state().questions[0]?.id,card.id,raw)
  }
  await h.say('就定在明天下午三点');assert.equal(h.state().calendarEvents.length,1)
})

test('date ranges require a particular day and precise clock minutes cannot become an implicit duration',async t=>{
  const h=setup(t);await h.say('帮我下周安排一个项目评审');assert.equal(h.state().questions[0]?.kind,'calendar')
  await h.say('下周一上午十点三十分钟到十二点');const item=h.state().calendarEvents[0]
  assert.deepEqual([item?.startAt,item?.endAt],['2026-12-14T02:30:00.000Z','2026-12-14T04:00:00.000Z'])
})

test('an outstanding calendar title leaves independent mail commands, focus and frozen approvals available',async t=>{
  const h=setup(t);await h.say('给 Maya 写一封邮件，正文是周五开会。')
  while(h.state().tasks[0]?.status!=='draft')await new Promise(resolve=>setTimeout(resolve,3))
  const draft=h.state().tasks[0];await h.say('发给 Maya')
  const approval=h.state().approvals[0],permit=h.state().sendPermission
  await h.say('帮我把明天下午三点加到日历');const question=h.state().questions[0]
  await h.say('给 Leo 写一封邮件，正文是时间待定。');await h.say('给 Leo 的草稿缩短')
  assert.equal(h.state().questions[0]?.id,question.id);assert.deepEqual(h.state().calendarEvents,[])
  const focus=h.state().focusTaskId;await h.say('产品评审',{questionId:question.id})
  const s=h.state();assert.equal(s.calendarEvents[0].title,'产品评审');assert.equal(s.focusTaskId,focus)
  assert.equal(s.approvals[0].id,approval.id);assert.equal(s.approvals[0].taskId,draft.id);assert.deepEqual(s.sendPermission,permit);assert.deepEqual(s.sent,[])
})

test('a supplied day period survives the missing-clock question and an invalid explicit duration never receives the default',async t=>{
  const h=setup(t);await h.say('明天下午安排一个产品评审');assert.equal(h.state().questions[0]?.kind,'calendar')
  await h.say('三点');assert.equal(h.state().calendarEvents[0]?.startAt,'2026-12-12T07:00:00.000Z')
  await h.say('帮我把明天下午四点的讨论加到日历，时长-30分钟');assert.equal(h.state().calendarEvents.length,1);assert.equal(h.state().questions[0]?.kind,'calendar')
  await h.say('持续1.5小时');assert.equal(h.state().calendarEvents[1]?.endAt,'2026-12-12T09:30:00.000Z')
})

test('calendar-first and time-first commands preserve the requested meeting title',async t=>{
  for(const raw of ['在日历上加一个明天上午10点的团队会议','明天上午10点帮我安排一个团队会议']){
    const h=setup(t);await h.say(raw);const row=h.state().calendarEvents[0]
    assert.deepEqual([row?.title,row?.startAt],['团队会议','2026-12-12T02:00:00.000Z'])
  }
})

test('two alternative start times require selecting a start and a foreign timezone requires an explicit Shanghai date and time',async t=>{
  const h=setup(t);await h.say('帮我把明天下午三点或四点的团队会议加到日历')
  const q=h.state().questions[0];assert.equal(h.state().calendarEvents.length,0);assert.match(q.text,/开始|哪一个/)
  await h.say('下午四点',{questionId:q.id});assert.equal(h.state().calendarEvents[0]?.startAt,'2026-12-12T08:00:00.000Z')
  await h.say('帮我把明天纽约时间下午三点的跨国评审加到日历');assert.equal(h.state().calendarEvents.length,1)
  assert.match(h.state().questions[0].text,/上海/)
  await h.say('上海时间后天下午三点');assert.equal(h.state().calendarEvents.at(-1)?.startAt,'2026-12-13T07:00:00.000Z')
})

test('model calendar fields override the local parser title and preserve description',()=>{
  const now=Date.parse('2026-12-18T21:00:00+08:00')
  const plan=calendarPlanFromRoute({calendar:{
    action:'add',title:'会议',description:'会议内容是测试提醒功能',
    date:'2026-12-18',start:'22:00',end:'22:30'
  }},'帮我安排一个今天晚上10:00的会议，会议内容是测试提醒功能。',now)
  assert.equal(plan?.title,'会议')
  assert.equal(plan?.description,'测试提醒功能')
  assert.equal(plan?.start?.minute,22*60)
  assert.equal(plan?.end?.minute,22*60+30)
  assert.equal(plan?.date,'2026-12-18')
})

test('midnight ends resolve to the next day instead of asking for another end time',()=>{
  const now=Date.parse('2026-12-18T23:00:00+08:00')
  const model=calendarPlanFromRoute({calendar:{
    action:'add',title:'会议',description:'如何使用agent',
    date:'2026-12-18',start:'23:30',end:'00:00'
  }},'帮我安排一个晚上，今天晚上11:30到12点的会议。会议内容《如何使用agent》',now)
  assert.ok(model)
  assert.equal(calendarQuestion(model,now),undefined)
  assert.deepEqual(eventTimes(model),{
    startAt:'2026-12-18T15:30:00.000Z',
    endAt:'2026-12-18T16:00:00.000Z',
    timeZone:'Asia/Shanghai',
    defaultDuration:false
  })

  const midnightShorthand=calendarPlanFromRoute({calendar:{
    action:'add',title:'会议',description:'如何使用agent',
    date:'2026-12-18',start:'23:30',end:'12:00'
  }},'帮我安排一个晚上，今天晚上11:30到12点的会议。会议内容《如何使用agent》',now)
  assert.ok(midnightShorthand)
  assert.equal(calendarQuestion(midnightShorthand,now),undefined)
  assert.equal(eventTimes(midnightShorthand).endAt,'2026-12-18T16:00:00.000Z')

  const fallback=calendarPlanFromRoute({},'帮我安排一个晚上，今天晚上11:30到12点的会议。会议内容《如何使用agent》',now)
  assert.ok(fallback)
  assert.equal(fallback.end?.ambiguous,true)
  assert.equal(calendarQuestion(fallback,now),undefined)
  assert.equal(eventTimes(fallback).endAt,'2026-12-18T16:00:00.000Z')
})

test('a newer calendar request supersedes stale calendar questions and a specific conflict answer is accepted beside a parallel task',async t=>{
  const h=setup(t)
  await h.say('帮我安排今天晚上11点到11点半的会议，内容是测试提醒功能。')
  await h.say('帮我安排一个晚上，今天晚上11:15到12点的会议。会议内容《如何使用agent》')
  assert.equal(h.state().questions.length,1)
  await h.say('给小林写一封 Atlas 项目周报')
  assert.equal(h.state().questions.length,2)
  await h.say('帮我安排一个今天晚上11点15分到11点45分的会议，会议内容《如何使用agent》')
  const questions=h.state().questions
  assert.equal(questions.length,2)
  assert.equal(questions.filter(q=>/冲突/.test(q.text)).length,1)
  assert.equal(questions.filter(q=>/联系人/.test(q.text)).length,1)
  await h.say('仍然添加，取消之前11点到11:30的会议。')
  assert.equal(h.state().questions.length,1)
  assert.match(h.state().questions[0]!.text,/联系人/)
  assert.ok(h.state().calendarEvents.some(e=>e.startAt==='2026-12-11T15:15:00.000Z'))
  assert.doesNotMatch(h.state().messages.at(-1)!.text,/请先指出要回答哪个问题/)
})
