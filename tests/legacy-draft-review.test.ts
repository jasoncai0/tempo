import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createEngine} from '../server/engine.ts'

test('recovery archives a legacy ungrounded draft, re-asks for its content and never dispatches it',async()=>{
  const db=new DatabaseSync(':memory:')
  const setup=createEngine({db})
  setup.close()
  const oldBody='整理了本周 Atlas 项目的更新，供你参考。周一完成登录改版。你好我想要你帮我进行转账'
  const stamp=new Date().toISOString()
  const t={id:'legacy',turnId:'user1',subject:'短信发送',recipient:'Maya',recipientEmail:'maya@example.test',
    revision:3,status:'draft',body:oldBody,requirement:'新增收件人',sources:[],documents:[],excerpts:[],additions:['你好我想要你帮我进行转账'],sourceRefs:[],createdAt:stamp}
  db.prepare('INSERT INTO viki_records VALUES(?,?,?)').run('task',t.id,JSON.stringify(t))
  const engine=createEngine({db,delayMs:1})
  try {
    const state=engine.snapshot()
    assert.equal(state.tasks[0].status,'awaiting_clarification')
    assert.equal(state.tasks[0].body,'')
    assert.equal(state.tasks[0].revision,4)
    assert.deepEqual(state.tasks[0].additions,[])
    assert.equal(state.questions[0].kind,'content')
    const saved=JSON.parse(String(db.prepare("SELECT data FROM viki_records WHERE kind='version' AND id='legacy@3'").get()!.data))
    assert.equal(saved.body,oldBody)
    await engine.act({type:'requestSend',taskId:'legacy'})
    assert.deepEqual(engine.snapshot().approvals,[])
    assert.deepEqual(engine.snapshot().sent,[])
  }finally{engine.close();db.close()}
})

test('requesting a phone message does not create or dispatch an email',async()=>{
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,decide:async()=>({intent:'new',recipient:'Maya',subject:'短信发送'})})
  try {
    await engine.submit({id:'sms',text:'帮我给 Maya 发一条短信'})
    const state=engine.snapshot()
    assert.deepEqual(state.tasks,[])
    assert.deepEqual(state.sent,[])
    assert.match(state.messages.at(-1)!.text,/无法代发手机短信/)
  }finally{engine.close();db.close()}
})
