import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createInbox, safeCorrection } from '../public/voice-inbox.js';
import { createDetector } from '../public/voice-audio.js';
import { createBridge } from '../server/voice.ts';

function fixture(t, extra = {}) {
  t.mock.timers.enable({apis:['setTimeout','Date'], now:1000});
  const sent = [], guards = [], drafts = [], errors = [];
  const inbox = createInbox({
    onSubmit: async m => { sent.push(m); }, onError: e => errors.push(e),
    onGuard: b => guards.push(b), onDraft: d => drafts.push(d), ...extra
  });
  const begin = () => inbox.begin('call-1');
  const say = (text, call = 'call-1') => {
    const id = inbox.begin(call);
    inbox.end(id);
    inbox.final(id, text);
    return id;
  };
  return {inbox, sent, guards, drafts, errors, begin, say, tick: ms => t.mock.timers.tick(ms)};
}

test('B13 click freezes its input boundary, waits for final in onset order and guards through delivery', async t => {
  let ack;
  const deliveries = [];
  const f = fixture(t, {onSubmit: m => { deliveries.push(m); return new Promise(r => ack = r); }});
  f.inbox.setMode('manual');
  const first = f.begin(); f.inbox.end(first);
  const second = f.begin(); f.inbox.end(second);
  f.inbox.final(second, '关于延期的邮件');
  f.tick(2000);
  f.inbox.submit(); f.inbox.submit();
  assert.equal(deliveries.length, 0);
  f.inbox.final(first, '给 Maya 写封');
  await turn();
  assert.deepEqual(deliveries[0].segmentIds, [first, second]);
  assert.match(deliveries[0].text,/给 Maya 写封.*关于延期的邮件/u);
  assert.equal(f.guards.at(-1),true);
  const third = f.say('接下来我还想修改');
  ack(); await turn();
  assert.deepEqual(f.drafts.at(-1).segments.map(s=>s.id),[third]);
  f.inbox.discard();
  assert.deepEqual(f.guards.filter((v,i,a)=>i===0 || v!==a[i-1]).slice(-2), [true,false]);
  assert.equal(deliveries.length,1);
});

test('B14 an incomplete clause survives a breath; concurrent auto and click submit once', async t => {
  const f = fixture(t);
  const a = f.say('给 Maya 写封……');
  f.tick(810); await turn(); assert.equal(f.sent.length,0);
  const b = f.say('关于延期的邮件');
  f.tick(799); assert.equal(f.sent.length,0);
  f.tick(1); f.inbox.submit(); await turn();
  assert.equal(f.sent.length,1);
  assert.deepEqual(f.sent[0].segmentIds,[a,b]);
});

test('B14 separate requests on the same breath window remain two messages', async t => {
  const f = fixture(t);
  const a = f.say('给 Maya 写周报。'); f.tick(300);
  const b = f.say('另给 Leo 写邀请。');
  f.tick(800); await turn();
  assert.deepEqual(f.sent.map(m=>m.segmentIds),[[a],[b]]);
  assert.equal(new Set(f.sent.map(m=>m.id)).size,2);
});

test('missing ASR final never submits a partial and requires a retry', async t => {
  const f = fixture(t);
  const id = f.begin(); f.inbox.partial(id,'先发'); f.inbox.end(id);
  f.tick(12500); await turn(); f.inbox.submit(); await turn();
  assert.deepEqual(f.sent,[]);
  assert.equal(f.guards.at(-1),true);
  assert.match(f.errors.join(' '),/重试|重说/);
  f.inbox.discard(); assert.equal(f.guards.at(-1),false);
});

test('B08 mismatched correction and redelivered final cannot replace the negation or recipient', async t => {
  const replies = new Map();
  const f = fixture(t, {correct: s => new Promise(r=>replies.set(s,r))});
  f.inbox.setMode('manual');
  const id = f.begin(); f.inbox.partial(id,'发给小林'); f.tick(360); await turn();
  f.inbox.end(id); f.inbox.final(id,'别发给小林'); await turn();
  replies.get('发给小林')?.('发给晓琳');
  replies.get('别发给小林')?.('发给小林');
  f.tick(800); await turn();
  f.inbox.final(id,'发给晓琳'); f.inbox.submit(); await turn();
  assert.equal(f.sent[0].text,'别发给小林');
  assert.equal(f.sent[0].segments[0].rawText,'别发给小林');
  assert.equal(safeCorrection('两天，别发给小林','两周，别发给晓琳'),'两天，别发给小林');
});

test('B15 prior connection survives reload, is explicitly submitted, and never merges with current speech', async t => {
  let value = null;
  const storage = {getItem:()=>value,setItem:(_,x)=>{value=x;}};
  const f = fixture(t,{storage});
  f.inbox.setMode('manual');
  const old = f.say('昨天的草稿'); f.inbox.disconnect(); await turn();
  const delivered = [];
  const box = createInbox({storage,onSubmit:async m=>delivered.push(m)});
  const fresh = box.begin('call-2'); box.end(fresh); box.final(fresh,'你能帮什么忙？');
  f.tick(800); await turn();
  assert.deepEqual(delivered.map(m=>m.segmentIds),[[fresh]]);
  box.submit(); await turn();
  assert.deepEqual(delivered.map(m=>m.segmentIds),[[fresh],[old]]);
  assert.equal(delivered[1].connectionId,'call-1');
});

test('uncertain delivery retries the original durable message id after a reload', async t => {
  let value = null, first;
  const storage = {getItem:()=>value,setItem:(_,x)=>{value=x;}};
  const f = fixture(t,{storage,onSubmit:async m=>{ first=m; throw Error('连接断开'); }});
  f.inbox.setMode('manual'); f.say('先别发'); f.inbox.submit(); await turn();
  const sent = [];
  const box = createInbox({storage,onSubmit:async m=>sent.push(m)});
  box.submit(); await turn();
  assert.equal(sent.length,1); assert.equal(first.id,sent[0].id);
});

test('local VAD retains onset audio, commits after silence and does not create a turn from background', () => {
  let starts=0, stops=0; const encoded=[];
  const detector = createDetector({
    onStart:()=>++starts,onChunk:(_,pcm)=>encoded.push(...pcm),onEnd:()=>++stops
  });
  const frame = amplitude => new Float32Array(480).fill(amplitude);
  for(let i=0;i<25;i++) detector.push(frame(0.001));
  assert.equal(starts,0);
  for(let i=0;i<12;i++) detector.push(frame(0.2));
  for(let i=0;i<30;i++) detector.push(frame(0.001));
  assert.equal(starts,1); assert.equal(stops,1);
  assert.ok(encoded.length>=12*480); assert.ok(encoded.includes(6553));
});

test('relay associates early partials and out-of-order completions with the original local segment', () => {
  const results=[], sent=[];
  const bridge = createBridge(x=>sent.push(x),e=>results.push(e));
  bridge.ingest({id:'a',audio:'AAAA'}); bridge.receive({type:'conversation.item.input_audio_transcription.delta',item_id:'ra',delta:'别'});
  bridge.ingest({id:'a',end:true});
  bridge.receive({type:'input_audio_buffer.committed',item_id:'ra'});
  bridge.ingest({id:'b',audio:'AAAA'}); bridge.ingest({id:'b',end:true});
  bridge.receive({type:'input_audio_buffer.committed',item_id:'rb'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'rb',transcript:'第二'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'ra',transcript:'别发给小林'});
  assert.deepEqual(results.map(e=>[e.type,e.id,e.text]),[['partial','a','别'],['final','b','第二'],['final','a','别发给小林']]);
  assert.deepEqual(sent.map(e=>e.type),['input_audio_buffer.append','input_audio_buffer.commit','input_audio_buffer.append','input_audio_buffer.commit']);
});

test('server Inbox recovery preserves groups and waits for durable writes before routing', async t => {
  let commit; const saved=[], removed=[];
  const f=fixture(t,{saveSegment:s=>saved.push(s),beforeSubmit:()=>new Promise(r=>commit=r),discardSegments:ids=>removed.push(...ids)});
  f.inbox.restore([{id:'past',groupId:'g',connectionId:'old',sequence:4,text:'保留',rawText:'保留'}]);
  const now=f.say('稍等','live');
  f.tick(800); await turn();
  assert.deepEqual(saved.map(s=>s.id),[now]); assert.equal(f.sent.length,0);
  commit(); await turn();
  assert.deepEqual(f.sent.map(m=>m.segmentIds),[[now]]);
  f.inbox.discard(); assert.deepEqual(removed,['past']);
});

test('clarification delivered between segments binds only the later answer and breaks the merge window', async t => {
  const f=fixture(t);
  const old=f.say('给 Maya 写周报。');
  f.inbox.boundary('question-1');
  const next=f.say('第一封');
  f.tick(800); await turn();
  assert.deepEqual(f.sent.map(m=>[m.segmentIds,m.questionId]),[[[old],null],[[next],'question-1']]);
});

test('two explicit independent requests inside a single VAD segment are independently traceable', async t => {
  const f=fixture(t);
  const original=f.say('给 Maya 写周报。另外给 Leo 写邀请。');
  f.tick(800); await turn();
  assert.deepEqual(f.sent.map(m=>m.text),['给 Maya 写周报。','另外给 Leo 写邀请。']);
  assert.equal(new Set(f.sent.flatMap(m=>m.segmentIds)).size,2);
  assert.ok(f.sent.every(m=>m.segments.every(s=>s.captureId===original)));
});

test('two complete new requests with distinct recipients can split even without a keyword', async t => {
  const f=fixture(t);
  f.say('给 Maya 写一封周报。'); f.tick(200);
  f.say('帮我给 Leo 起草一封邀请。'); f.tick(800); await turn();
  assert.equal(f.sent.length,2);
});

test('trace contains onset, first partial, final and submit for a segment in event order', async t => {
  const events=[];
  const f=fixture(t,{onTrace:e=>events.push(e)});
  const id=f.begin(); f.inbox.partial(id,'给'); f.inbox.partial(id,'给 Maya');
  f.inbox.end(id); f.inbox.final(id,'给 Maya 写周报。'); f.tick(800); await turn();
  assert.deepEqual(events.map(e=>e.type),['voice.onset','voice.partial','voice.final','voice.submit']);
  assert.ok(events.every(e=>typeof e.at==='number' && (e.segmentId===id || e.segmentIds?.includes(id))));
});

test('correction cannot move decimal points, split a negation, or change an address', () => {
  for(const [raw,candidate] of [
    ['金额是3.20元','金额是32.0元'],
    ['不要发给小林','不，要发给小林'],
    ['请发给 lee.a@example.com','请发给 leea@example.com'],
    ['别发给小林','别发给小，林']
  ]) assert.equal(safeCorrection(raw,candidate),raw);
  assert.equal(safeCorrection('请看看进度','请看看进度。'),'请看看进度。');
});

test('a late ASR final does not join a new utterance past the maximum breath window or let it overtake', async t => {
  const f=fixture(t);
  const first=f.begin();f.inbox.partial(first,'给 Maya 写封');f.inbox.end(first);
  f.tick(1800);const next=f.say('改给 Leo');f.tick(800);await turn();
  assert.deepEqual(f.sent,[]);
  f.inbox.final(first,'给 Maya 写封周报。');await turn();
  assert.deepEqual(f.sent.map(m=>m.segmentIds),[[first],[next]]);
});

test('joining from a fresh browser continues the stored sequence even if the server Inbox is empty', t => {
  const f=fixture(t);
  f.inbox.restore([],81);
  f.begin();
  assert.equal(f.drafts.at(-1).segments[0].sequence,82);
});

test('a partial for a later item arriving before either commit acknowledgement cannot change the earlier segment', () => {
  const events=[];
  const bridge=createBridge(()=>{},e=>events.push(e));
  bridge.ingest({id:'first',audio:'AAAA'});bridge.ingest({id:'first',end:true});
  bridge.ingest({id:'second',audio:'AAAA'});bridge.ingest({id:'second',end:true});
  bridge.receive({type:'conversation.item.input_audio_transcription.delta',item_id:'up2',delta:'第二'});
  assert.deepEqual(events,[]);
  bridge.receive({type:'input_audio_buffer.committed',item_id:'up1'});
  bridge.receive({type:'input_audio_buffer.committed',item_id:'up2'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'up2',transcript:'第二句'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'up1',transcript:'第一句'});
  assert.deepEqual(events.map(e=>[e.type,e.id,e.text]),[
    ['partial','second','第二'],['final','second','第二句'],['final','first','第一句']
  ]);
});

test('final preserves the exact rejected correction with its source revision for review', async t => {
  const f=fixture(t,{correct:async()=> '金额是32.0元。'});
  f.inbox.setMode('manual');const id=f.say('金额是3.20元');
  await turn();f.inbox.submit();await turn();
  const [saved]=f.sent[0].segments;
  assert.equal(saved.id,id);assert.equal(saved.text,'金额是3.20元');
  assert.equal(saved.correction,'rejected'); assert.equal(saved.correctionCandidate,'金额是32.0元。');
  assert.equal(saved.correctionRevision,saved.revision);
});

test('the playback interruption owns its onset ID before UI guard observers cancel their playback queue', t => {
  const order=[];
  const f=fixture(t,{
    onTrace:e=>order.push([e.type,e.segmentId]),onOnset:id=>order.push(['interrupt',id]),
    onGuard:active=>{if(active)order.push(['guard']);}
  });
  const id=f.begin();
  assert.deepEqual(order,[['voice.onset',id],['interrupt',id],['guard']]);
});

test('the main composer publishes an entire corrected turn in onset order, preserving typed words and manual edits',async t=>{
  const answers=new Map()
  const f=fixture(t,{getComposerText:()=>'想先核对。',correct:raw=>new Promise(resolve=>answers.set(raw,resolve))})
  const a=f.begin();f.inbox.partial(a,'请帮我起草一封右件');f.inbox.end(a)
  const b=f.begin();f.inbox.end(b);f.inbox.final(b,'给 Maya。');await turn()
  answers.get('给 Maya。')('给 Maya。');await turn()
  assert.equal(f.drafts.at(-1).composerText,'想先核对。')
  assert.equal(f.drafts.at(-1).waitingFinal,true)
  assert.equal(f.inbox.editComposer('先确认时间。'),true)
  f.inbox.final(a,'请帮我起草一封右件');await turn()
  answers.get('请帮我起草一封右件')('请帮我起草一封邮件。');await turn()
  assert.match(f.drafts.at(-1).composerText,/先确认时间。.*一封邮件。.*给 Maya/u)
  f.tick(3000);await turn();assert.deepEqual(f.sent,[])
  f.inbox.editComposer('确认发送')
  await f.inbox.submit();await f.inbox.submit()
  assert.equal(f.sent.length,1)
  assert.equal(f.sent[0].text,'确认发送');assert.equal(f.sent[0].edited,true)
  assert.deepEqual(f.sent[0].segmentIds,[a,b])
  assert.deepEqual(f.sent[0].segments.map(s=>s.rawText),['请帮我起草一封右件','给 Maya。'])
  assert.equal(f.drafts.at(-1).cleared,true)
})

test('only a contextual mail homophone is accepted and cannot alter a name, approval or amount',()=>{
  assert.equal(safeCorrection('帮我起草一封右件','帮我起草一封邮件。'),'帮我起草一封邮件。')
  for(const [raw,candidate] of [['我放在右件','我放在邮件'],['不要写一封右件','要写一封邮件'],['确认发送？','确认发送。'],['写一封右件给小林','写一封邮件给晓琳'],['写一封右件金额是两元','写一封邮件金额是两千元']])
    assert.equal(safeCorrection(raw,candidate),raw)
})

test('failed recognition can be discarded independently without losing the usable composer content',async t=>{
  const f=fixture(t)
  f.inbox.setMode('manual')
  const good=f.say('保留这句'),bad=f.begin()
  f.inbox.partial(bad,'未定稿');f.inbox.fail(bad)
  assert.equal(f.drafts.at(-1).failed,true)
  f.inbox.discardFailed()
  assert.equal(f.drafts.at(-1).composerText,'保留这句')
  await f.inbox.submit()
  assert.deepEqual(f.sent.map(m=>m.segmentIds),[[good]])
})

test('contextual homophone corrections need a fitting construction and preserve time, amount and recipient',()=>{
  for(const [raw,corrected] of [
    ['请查收附见','请查收附件。'],['请参加下午三点的会义','请参加下午三点的会议。'],
    ['帮我拟一封油件','帮我拟一封邮件。']
  ])assert.equal(safeCorrection(raw,corrected),corrected)
  for(const [raw,candidate] of [
    ['我读的是附见','我读的是附件'],['油件漏油了','邮件漏油了'],['这个词读作会义','这个词读作会议'],
    ['下午三点的会义','下午四点的会议'],['请查收附见中的 3.20 元账单','请查收附件中的 32.0 元账单'],
    ['请晓琳查收附见','请小林查收附件']
  ])assert.equal(safeCorrection(raw,candidate),raw)
})

test('automatic submission keeps its locked message out of the composer while delivery awaits acknowledgement',async t=>{
  let release
  const f=fixture(t,{onSubmit:()=>new Promise(resolve=>{release=resolve})})
  await turn();f.say('你好');f.tick(801);await turn()
  assert.equal(f.drafts.at(-1).submitting,true)
  assert.equal(f.drafts.at(-1).hasPending,true)
  assert.equal(f.drafts.at(-1).hasComposerDraft,false)
  assert.equal(f.drafts.at(-1).composerText,'')
  assert.equal(f.inbox.editComposer('另一个请求'),false)
  release();await turn()
  assert.equal(f.drafts.at(-1).submitting,false)
})

test('a spoken send request after answering a content question remains automatic while the answer awaits its HTTP reply',async t=>{
  const pending=Promise.withResolvers(), delivered=[]
  const f=fixture(t,{onSubmit:async message=>{
    delivered.push(message)
    if(delivered.length===1)await pending.promise
  }})
  f.inbox.boundary({questionId:'content-question'})
  const answer=f.say('正文是：会议改到周五下午三点。')
  f.tick(801);await turn()
  f.inbox.boundary(null)
  const request=f.say('发出去。')
  f.tick(801);await turn()
  assert.deepEqual(delivered.map(m=>m.id),[answer])
  pending.resolve();await turn()
  assert.deepEqual(delivered.map(m=>[m.id,m.mode,m.questionId]),[[answer,'auto','content-question'],[request,'auto',null]])
  assert.equal(f.drafts.at(-1).composerText,'')
  assert.equal(f.drafts.at(-1).hasPending,false)
})
