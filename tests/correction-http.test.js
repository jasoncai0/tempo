import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {handleVoice} from '../server/voice.ts'

test('the correction endpoint accepts contextually clear dictation corrections and preserves protected words',async t=>{
  const originalFetch=globalThis.fetch
  const originalKey=process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY='test-only'
  t.after(()=>{if(originalKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=originalKey})
  let candidate='帮我起草一封邮件。'
  t.mock.method(globalThis,'fetch',async (url,request)=>{
    assert.equal(url,'https://api.openai.com/v1/chat/completions')
    assert.ok(JSON.parse(request.body).messages.some(m=>m.role==='user'))
    return Response.json({choices:[{message:{content:candidate}}]})
  })
  const app=createServer((req,res)=>handleVoice(req,res,new URL(req.url,'http://localhost').pathname))
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(done=>app.close(done)))
  const correct=async text=>{
    const res=await originalFetch('http://127.0.0.1:'+app.address().port+'/api/voice/correct',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text})
    })
    assert.equal(res.status,200)
    return res.json()
  }
  const corrected=await correct('帮我起草一封右件')
  assert.equal(corrected.text,'帮我起草一封邮件。')
  assert.equal(corrected.status,'corrected')
  candidate='发给晓琳 25 元。'
  const blocked=await correct('别发给小林 250 元。')
  assert.equal(blocked.text,'别发给小林 250 元。')
  assert.equal(blocked.status,'retained')
})
