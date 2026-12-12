import test from 'node:test'
import assert from 'node:assert/strict'
import { draftContent, explicitAddition, isContentAnswer, isTransferAction } from '../server/draft-content.ts'
import { quickRoute, projectSources, makeEvidence, composeLocal, groundedBody, draftFraming } from '../server/engine-skill.ts'

test('project fixtures require an explicit source and unrelated or negated project names cannot enable them',()=>{
  for(const request of ['给 Maya 写一封周报','给 Leo 写封邀请邮件','给 Maya 写 Orion 项目周报','给 Maya 写无关 Atlas 的周报','不要用演示项目资料，给 Leo 写邀请','给 Leo 写邮件，正文：Atlas 只是产品代号。']){
    assert.notEqual(draftContent(request).mode,'atlas',request)
  }
  for(const request of ['给 Maya 写一封 Atlas 项目周报','看这周的项目资料，给 Maya 写进展邮件','使用演示项目资料给 Leo 写周报']){
    assert.equal(draftContent(request).mode,'atlas',request)
  }
})

test('a specific topic or explicit content is extracted without the surrounding instruction or invented facts',()=>{
  for(const [raw,fact] of [
    ['给 Maya 写邮件，正文：周五下午三点开会。','周五下午三点开会'],
    ['给 Leo 写封邮件，告诉他会议改到周五下午三点。写得简短些，先别发送。','会议改到周五下午三点'],
    ['给 Maya 写一封关于接口验收已经通过的邮件','接口验收已经通过'],
    ['帮我写封邮件，请通知对方会议取消。','会议取消']
  ]){
    const source=draftContent(raw)
    assert.equal(source.mode,'user',raw)
    assert.ok(source.facts.some(f=>f.includes(fact)))
    const t={recipient:'Maya',contentSource:source,subject:source.subject||'邮件',style:'normal'}
    const body=composeLocal(t,makeEvidence(t,projectSources(Date.now())))
    assert.ok(body.includes(fact))
    assert.doesNotMatch(body,/Atlas|周一|登录|翻译审校|下周|帮我|写[封得]|请通知对方|先别发送/)
  }
})
test('an unsupported transfer request stays outside email even while a draft is pending',()=>{
  for(const raw of ['你好我想要你帮我进行转账','请转账 300 元','麻烦帮我把五百元转给小林','帮我转账，不用写邮件']){
    assert.ok(isTransferAction(raw),raw)
    assert.equal(quickRoute(raw,true).intent,'chat')
    assert.equal(draftContent(raw,{answer:true}).mode,'missing')
    assert.equal(isContentAnswer(raw),false)
  }
  const mail='给 Maya 写封邮件，提醒她周五前转账三百元。'
  assert.equal(isTransferAction(mail),false)
  assert.equal(quickRoute(mail,false).intent,'new')
  const source=draftContent(mail)
  assert.equal(source.mode,'user')
  const t={recipient:'Maya',contentSource:source,subject:'转账提醒'}
  const body=composeLocal(t,makeEvidence(t,[]))
  assert.match(body,/周五前转账三百元/);assert.doesNotMatch(body,/已转账|转账成功|提醒她|Atlas/)
})

test('explicit clarification can supply user words, while unrelated chat cannot silently fill a slot',()=>{
  assert.ok(isContentAnswer('会议改到周五下午三点'))
  assert.ok(isContentAnswer('请通知对方周五前转账'))
  for(const raw of ['今天的饭很好吃','你好，有空聊聊吗？','我应该怎么转账？','发出去','查查进度','写得短些'])assert.equal(isContentAnswer(raw),false,raw)
  assert.equal(draftContent('茶叶已经寄出。',{answer:true}).mode,'user')
  assert.equal(draftContent('这次只写风险',{answer:true}).mode,'missing')
  assert.equal(explicitAddition('改给 Leo，再加一句“周五见面”。'),'周五见面。')
  assert.equal(explicitAddition('帮我转账'),undefined)
})

test('unapproved stored sources and example framing cannot introduce project claims into an invitation',()=>{
  const docs=projectSources(new Date(2026,11,8).getTime())
  const source=draftContent('给 Maya 写一封邀请，正文：请周三来家里吃饭。')
  const task={contentSource:source,recipient:'Maya',subject:'邀请',scope:'all',style:'detailed'}
  const facts=makeEvidence(task,docs), body=composeLocal(task,facts), framing=draftFraming(task)
  assert.doesNotMatch(body,/Atlas|项目|审校|改版|我可以|后续安排/)
  assert.doesNotMatch(framing.join(''),/Atlas|项目|审校|改版|后续安排/)
  assert.ok(groundedBody(body,facts,framing,false))
  assert.equal(groundedBody(body+'明天下午付款。',facts,framing,false),false)
  assert.deepEqual(makeEvidence({subject:'项目周报'},docs),[])
  assert.equal(groundedBody('请转账。',['请转账？'],[],false),false)
  assert.equal(groundedBody('金额 320 元。',['金额 3.20 元。'],[],false),false)
})

test('natural body clauses, named invitation topics, and explicit factual details survive without meta instructions',()=>{
  for(const [raw,expected] of [
    ['给 Maya 写封邮件，明天下午三点开会，写得简短些。','明天下午三点开会'],
    ['写封邮件邀请 Leo 参加周五的设计评审。','参加周五的设计评审'],
    ['给 Leo 写封邮件，主题是会议安排，周四早上九点在南门见面。','周四早上九点在南门见面'],
    ['给 Maya 写封邮件说会议已经取消。','会议已经取消']
  ]){
    const s=draftContent(raw)
    assert.equal(s.mode,'user',raw)
    assert.ok(s.facts.join('').includes(expected),JSON.stringify(s))
    assert.doesNotMatch(s.facts.join(''),/写得|写封|邮件|帮我/)
  }
  const unrelated=draftContent('给 Maya 写邮件，正文：会议取消。顺便帮我转账。')
  assert.equal(unrelated.facts.join(''),'会议取消。')
  assert.equal(draftContent('帮我订咖啡',{answer:true}).mode,'missing')
})

test('changing sentence boundaries can reverse a fact and must invalidate model prose',()=>{
  assert.equal(groundedBody('不。会延期。',['不会延期。'],[],false),false)
  assert.ok(groundedBody('你好！\n会议取消。\n谢谢！',['会议取消。'],['你好！','谢谢！'],false))
})

test('project words quoted for the recipient are content, not authorization to search the project',()=>{
  for(const request of [
    '给 Maya 写邮件，告诉她 Atlas 项目进展尚未公布。',
    '写封邮件说 Atlas 项目周报已取消。',
    '给 Maya 写邮件，Atlas 项目进展已经暂停。'
  ]){
    const source=draftContent(request)
    assert.equal(source.mode,'user',request)
    const facts=makeEvidence({contentSource:source},projectSources(Date.now()))
    assert.doesNotMatch(facts.join(''),/登录改版|翻译审校/)
  }
})

test('a topic alone preserves the subject but asks what the mail should actually say',()=>{
  for(const [request,subject] of [
    ['给 Maya 写封邮件，主题：预算。','预算'],
    ['给 Maya 写一封关于明年预算的邮件','明年预算'],
    ['给 Maya 写一封关于接口验收的邮件','接口验收']
  ]){
    assert.deepEqual(draftContent(request),{mode:'missing',facts:[],subject})
  }
  const concrete=draftContent('给 Maya 写封邮件，主题：预算已确认。')
  assert.deepEqual(concrete,{mode:'user',facts:['预算已确认。'],subject:'预算已确认'})
})

test('names mentioned inside the stated body do not become recipients or turn a drafting request into a comparison',()=>{
  const specific=quickRoute('给 Leo 写封邮件，正文：Maya 和我周五开会。',false)
  assert.equal(specific.intent,'new')
  assert.equal(specific.recipient,'Leo')
  const missing=quickRoute('写封邮件，正文：Maya 下周休假。',false)
  assert.equal(missing.intent,'new');assert.ok(!missing.recipient)
})

test('references to a different project or an example writing style do not select Atlas facts',()=>{
  for(const raw of [
    '请参考 Orion 的项目资料给 Maya 写周报','查银河项目资料，给 Maya 写封进展邮件',
    '给 Maya 写封周报，格式像 Atlas 项目周报即可',
    '给 Maya 写一封周报，参考 Atlas 项目周报的格式'
  ])assert.notEqual(draftContent(raw).mode,'atlas',raw)
})

test('a delivery direction after the closing quote is metadata, including when the quote is the whole body',()=>{
  for(const raw of ['给 Maya 写封邮件，正文是“借给100块钱”发送给maya。','把“借给100块钱”作为邮件发送给Maya。','给 Maya 写封邮件，正文是‘借给100块钱’发送给 Maya。']){
    assert.deepEqual(draftContent(raw).facts,['借给100块钱。'])
  }
  assert.deepEqual(draftContent('给 Leo 写邮件，正文是“请把附件发送给 Maya。”').facts,['请把附件发送给 Maya。'])
})
