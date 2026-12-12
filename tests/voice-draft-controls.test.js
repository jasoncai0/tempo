import test from 'node:test'
import assert from 'node:assert/strict'
import {createInbox} from '../public/voice-inbox.js'
const turn=()=>new Promise(resolve=>setImmediate(resolve))
function setup(options={}) {
  const sent=[],controls=[]
  const box=createInbox({onSubmit:async msg=>sent.push(msg),onControl:c=>controls.push(c),...options})
  box.setMode('manual')
  function say(text){const id=box.begin('microphone');box.end(id);box.final(id,text);return id}
  return {box,sent,say,controls}
}
test('edits survive reloading, preserve original recognition and use the edited target on submit',async()=>{
  const values=new Map(),storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}
  const first=setup({storage})
  const id=first.say('写给 Maya')
  assert.equal(first.box.edit(id,'写给 Leo'),true)
  const next=setup({storage})
  await next.box.submit()
  assert.equal(next.sent[0].rawText,'写给 Maya')
  assert.equal(next.sent[0].text,'写给 Leo')
  assert.equal(next.sent[0].edited,true)
})
test('spoken local controls can amend and submit a manual draft, without submitting the command',async()=>{
  const {box,sent,say,controls}=setup()
  say('给 Maya 写邀请')
  say('把上一句改成给 Leo 写邀请。')
  say('提交发言。')
  await turn()
  assert.deepEqual(sent.map(m=>m.text),['给 Leo 写邀请'])
  say('切换到自动提交模式。')
  assert.deepEqual(controls.map(c=>c.type),['auto'])
  box.disconnect()
})
test('a speech reply binds the card heard at onset, even if another preview arrives later',async()=>{
  const {box,sent,say}=setup()
  box.boundary({approvalId:'approval-a'})
  say('确认发送')
  box.boundary({approvalId:'approval-b'})
  await box.submit()
  assert.equal(sent[0].approvalId,'approval-a')
})
test('editing cannot replace a delivery in flight and blank segments can be removed',async()=>{
  let ack
  const {box,say}=setup({onSubmit:()=>new Promise(r=>{ack=r})})
  const a=say('不要保留这一段'), b=say('给 Leo 写邀请')
  box.edit(a,'')
  const delivery=box.submit()
  assert.equal(box.edit(b,'改给 Maya'),false)
  ack(); await delivery
})

test('a manual submit waiting on the last ASR final drains the previously locked words after a local control',async()=>{
  const {box,say,sent,controls}=setup()
  say('给 Maya 写邀请')
  const finalControl=box.begin('microphone')
  box.end(finalControl)
  await box.submit()
  assert.equal(sent.length,0)
  box.final(finalControl,'关闭语音播报')
  await turn()
  assert.deepEqual(controls,[{type:'speechOff'}])
  assert.deepEqual(sent.map(m=>m.text),['给 Maya 写邀请'])
})

test('an aggregate edit preserves untouched independent messages and spoken confirmation bindings',async()=>{
  const {box,sent,say}=setup()
  box.boundary({approvalId:'heard-card'})
  const one=say('给 Maya 写一封周报。'),two=say('另外给 Leo 写邀请。')
  assert.equal(box.editComposer('给 Maya 写一封风险周报。 另外给 Leo 写邀请。'),true)
  await box.submit()
  assert.deepEqual(sent.map(m=>[m.text,m.segmentIds,m.approvalId]),[
    ['给 Maya 写一封风险周报。',[one],null],['另外给 Leo 写邀请。',[two],'heard-card']
  ])
  assert.equal(sent[0].edited,true)
})

test('a standalone spoken control delegates a keyboard-only submit and preserves its text',async()=>{
  const drafts=[],commands=[]
  const {say,sent}=setup({getComposerText:()=>'键盘原稿',onDraft:d=>drafts.push(d),onControl:c=>commands.push(c.type)})
  say('提交发言。');await turn()
  assert.deepEqual(sent,[])
  assert.deepEqual(commands,['submit'])
  assert.equal(drafts.at(-1).cleared,false)
})

test('an explicit same-text input event never renews voice-only authority and survives a reload',async()=>{
  const values=new Map(), storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}
  const original=setup({storage})
  original.box.boundary({approvalId:'heard'})
  original.say('确认发送')
  assert.equal(original.box.editComposer('确认发送'),true)
  const saved=setup({storage});await saved.box.submit()
  assert.equal(saved.sent[0].edited,true)
  assert.equal(saved.sent[0].rawText,'确认发送')
  assert.equal(saved.sent[0].segments[0].approvalId,'heard')
  assert.ok(!saved.sent[0].approvalId)
})

test('voice send targets and permission version are frozen at onset and cannot be inherited from a later selection',async()=>{
  let target={draftId:'draft-1',draftRevision:2,draftSelected:true,sendPermissionVersion:0,sendContextId:'session-a'}
  const {box,sent}=setup({getSendTarget:()=>target})
  const id=box.begin('mic')
  target.draftRevision=3;target.sendPermissionVersion=1
  box.end(id);box.final(id,'确认发送');await box.submit()
  assert.deepEqual([sent[0].draftId,sent[0].draftRevision,sent[0].sendPermissionVersion],['draft-1',2,0])
  assert.equal(sent[0].segments[0].draftRevision,2)
  assert.equal(sent[0].draftSelected,true)
  assert.equal(sent[0].segments[0].draftSelected,true)
  assert.equal(sent[0].sendContextId,'session-a')
  assert.equal(sent[0].segments[0].sendContextId,'session-a')
  const a=box.begin('mic');box.end(a);box.final(a,'确认')
  target={approvalId:'new-card',sendPermissionVersion:2,sendContextId:'session-b'}
  const b=box.begin('mic');box.end(b);box.final(b,'发送')
  await box.submit()
  assert.ok(!sent[1].approvalId && !sent[1].draftId && sent[1].sendPermissionVersion==null)
  assert.equal(sent[1].segments[1].approvalId,'new-card')
  target={draftId:'draft-1',draftRevision:4,draftSelected:true,sendPermissionVersion:2,sendContextId:'session-b'}
  const c=box.begin('mic');box.end(c);box.final(c,'确认')
  delete target.draftSelected
  const d=box.begin('mic');box.end(d);box.final(d,'发送')
  await box.submit()
  assert.ok(!sent[2].draftId && !sent[2].draftSelected)
})
