import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as turn} from 'node:timers/promises'
import {createInbox} from '../public/voice-inbox.js'

function harness(t,extra={}){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000})
  const drafts=[],sent=[],corrected=[]
  const box=createInbox({onDraft:d=>drafts.push(d),onSubmit:async m=>sent.push(m),correct:async raw=>{corrected.push(raw);return raw+'。'},...extra})
  return {box,drafts,sent,corrected,begin:(c='fn')=>box.begin(c,{pushToTalk:true}),tick:ms=>t.mock.timers.tick(ms)}
}

test('Fn mirrors raw partials while held, postpones an early final and correction, and settles after delivery acknowledgement',async t=>{
  const done=Promise.withResolvers(),h=harness(t,{onDelivered:()=>done.promise})
  const id=h.begin()
  for(const raw of ['打开','打开会议记录']){h.box.partial(id,raw);assert.equal(h.drafts.at(-1).composerText,raw);h.tick(500);await turn()}
  h.box.final(id,'打开会议记录');h.box.end(id);h.box.boundary({questionId:'new'})
  h.tick(15000);await turn();assert.deepEqual(h.corrected,[]);assert.deepEqual(h.sent,[])
  let settled=false
  h.box.releaseHold('fn');const waiting=h.box.whenCaptureSettled('fn').then(()=>{settled=true})
  await turn();assert.deepEqual(h.corrected,['打开会议记录']);assert.equal(h.sent.length,1)
  assert.deepEqual([h.sent[0].text,h.sent[0].rawText],['打开会议记录。','打开会议记录']);assert.equal(settled,false)
  done.resolve();await waiting
})

test('Fn release waits for a late final, leaves typed and manual drafts editable and avoids sending mixed speech automatically',async t=>{
  const h=harness(t,{getComposerText:()=>'键入的开头'})
  const id=h.begin();h.box.partial(id,'补入');assert.equal(h.drafts.at(-1).composerText,'键入的开头 补入')
  h.box.partial(id,'补入正文');h.box.end(id);h.box.releaseHold('fn')
  let settled=false;const wait=h.box.whenCaptureSettled('fn').then(()=>{settled=true})
  await turn();assert.equal(settled,false);assert.deepEqual(h.corrected,[])
  h.box.final(id,'补入正文');await wait
  assert.equal(h.drafts.at(-1).composerText,'键入的开头 补入正文。');assert.deepEqual(h.sent,[])
  await h.box.submit();assert.equal(h.sent[0].rawText,'补入正文');assert.ok(h.sent[0].edited)
  h.box.setMode('manual');const next=h.begin();h.box.end(next);h.box.releaseHold('fn');h.box.final(next,'刚说的话')
  await h.box.whenCaptureSettled('fn');assert.equal(h.sent.length,1)
})

test('taking over an active VAD segment cancels its speculative correction and uses only the final after release',async t=>{
  const h=harness(t),id=h.box.begin('vad');h.box.partial(id,'会议记录');assert.equal(h.drafts.at(-1).composerText,'')
  assert.equal(h.box.holdSegment(id),true);assert.equal(h.drafts.at(-1).composerText,'会议记录')
  h.tick(250);await turn();assert.deepEqual(h.corrected,[])
  h.box.end(id);h.box.releaseHold('vad');h.box.final(id,'会议取消');await h.box.whenCaptureSettled('vad')
  assert.deepEqual(h.corrected,['会议取消']);assert.equal(h.sent[0].text,'会议取消。')
})

test('a failed transport settles with the original retry and scoped disconnect preserves the next live hold',async t=>{
  let fail=true;const attempts=[],h=harness(t,{onSubmit:async m=>{attempts.push(m.id);if(fail)throw Error('offline')}})
  const old=h.begin('old');h.box.end(old);h.box.releaseHold('old');h.box.final(old,'保留这段')
  await h.box.whenCaptureSettled('old');assert.equal(h.drafts.at(-1).retrying,true)
  const current=h.begin('next');h.box.partial(current,'第二段');h.box.disconnect('old')
  assert.equal(h.drafts.at(-1).composerText,'第二段');fail=false;await h.box.retry();assert.equal(attempts[0],attempts[1])
  h.box.end(current);h.box.releaseHold('next');h.box.final(current,'第二段');await h.box.whenCaptureSettled('next')
  assert.equal(attempts.length,3)
})

test('empty, timed-out, and local-control captures settle after release without delivering partial or command text',async t=>{
  const h=harness(t),commands=[]
  await h.box.whenCaptureSettled('empty')
  for(const [id,text] of [['timeout',null],['empty','']]){
    const s=h.begin(id);h.box.partial(s,'暂时结果');h.box.end(s);h.box.releaseHold(id)
    if(text===null)h.tick(12001);else h.box.final(s,text)
    await h.box.whenCaptureSettled(id);assert.deepEqual(h.sent,[]);h.box.discardFailed()
  }
  const ctrl=createInbox({onControl:c=>commands.push(c.type)})
  const s=ctrl.begin('cmd',{pushToTalk:true});ctrl.partial(s,'提交发言');ctrl.final(s,'提交发言')
  assert.deepEqual(commands,[]);ctrl.releaseHold('cmd');await ctrl.whenCaptureSettled('cmd');assert.deepEqual(commands,['submit'])
})

test('typing into a live Fn partial keeps the editor change and original ASR evidence until manual submission',async t=>{
  const saved=[],h=harness(t,{saveSegment:s=>saved.push(s)}),id=h.begin()
  h.box.partial(id,'会议');assert.equal(h.box.editComposer('项目会议'),true);assert.deepEqual(saved,[])
  h.box.partial(id,'会议取消');assert.equal(h.drafts.at(-1).composerText,'项目会议取消')
  h.box.end(id);h.box.releaseHold('fn');h.box.final(id,'会议取消。');await h.box.whenCaptureSettled('fn')
  assert.equal(h.drafts.at(-1).composerText,'项目会议取消。');assert.deepEqual(h.sent,[])
  assert.equal(saved.at(-1).rawText,'会议取消。');await h.box.submit()
  assert.equal(h.sent[0].text,'项目会议取消。');assert.equal(h.sent[0].edited,true)
})

test('a late spoken submit control waits through the acknowledgement of the manual draft it submits',async t=>{
  const done=Promise.withResolvers(),h=harness(t,{onDelivered:()=>done.promise});h.box.setMode('manual')
  const first=h.begin();h.box.end(first);h.box.releaseHold('fn');h.box.final(first,'今天开会');await h.box.whenCaptureSettled('fn')
  const control=h.begin();h.box.end(control);h.box.releaseHold('fn');let settled=false
  const waiting=h.box.whenCaptureSettled('fn').then(()=>{settled=true})
  h.box.final(control,'提交发言');await turn();assert.equal(h.sent[0].text,'今天开会。');assert.equal(settled,false)
  done.resolve();await waiting
})

test('buffered Fn audio keeps the original card and send target even when the connection becomes ready later',async t=>{
  const h=harness(t,{getSendTarget:()=>({approvalId:'later',sendPermissionVersion:2,sendContextId:'later-session'})})
  h.box.boundary({questionId:'later-question'})
  const frozen={pushToTalk:true,binding:{questionId:'heard-question'},sendTarget:{approvalId:'heard-approval',sendPermissionVersion:1,sendContextId:'heard-session'}}
  const id=h.box.begin('buffered',frozen);h.box.end(id);h.box.releaseHold('buffered');h.box.final(id,'第一项')
  await h.box.whenCaptureSettled('buffered')
  assert.deepEqual([h.sent[0].questionId,h.sent[0].approvalId,h.sent[0].sendPermissionVersion,h.sent[0].sendContextId],['heard-question','heard-approval',1,'heard-session'])
})
