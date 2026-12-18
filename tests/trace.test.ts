import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import http from 'node:http'
import {setTimeout as sleep} from 'node:timers/promises'
import {openTraceStore,createTracer,tracedLlmProvider,tracedTtsProvider} from '../server/trace.ts'
import {createEngine} from '../server/engine.ts'
import {createDemoHttp} from '../server/http.ts'
import {handleVoice} from '../server/voice.ts'

function description(capability: string, id: string, model: string) {
  return {capability,id,model,available:true}
}

test('trace store records nested spans, redacts secrets and truncates large fields', () => {
  const db=new DatabaseSync(':memory:')
  const store=openTraceStore(db,{maxTraces:3})
  const root=store.startTrace('根链路',{
    apiKey:'sk-this-is-a-secret',
    prompt:'Bearer abcdefghij',
  })
  const child=store.startSpan({
    traceId:root,parentId:root,name:'工具调用',kind:'tool',input:{query:'hello',big:'x'.repeat(20000)},
  })
  store.finishSpan(child,{output:{ok:true}})
  store.finishSpan(root,{output:{done:true}})

  const detail=store.getTrace(root)
  assert.ok(detail)
  assert.equal(detail.spans.length,2)
  assert.equal(detail.trace.id,root)
  assert.equal(detail.trace.input.apiKey,'[已脱敏]')
  assert.equal(detail.trace.input.prompt,'[已脱敏]')
  assert.equal(detail.spans[1].input.__tempoTruncated,true)
  assert.equal(detail.spans[1].parentId,root)
  assert.equal(detail.spans[1].status,'ok')
  assert.ok(detail.spans[1].durationMs >= 0)

  for(let index=0;index<4;index++){
    const id=store.startTrace('旧链路 '+index,{index})
    store.finishSpan(id)
  }
  assert.equal(store.listTraces().length,3)
  assert.equal(store.getTrace(root),undefined)
})

test('tracer nests LLM and speech calls under the active engine step', async () => {
  const db=new DatabaseSync(':memory:')
  const store=openTraceStore(db)
  const tracer=createTracer(store)
  let llmInput:any
  const llm:any={
    capability:'llm',id:'fake',model:'fake-chat',available:true,
    describe:()=>description('llm','fake','fake-chat'),
    async chat(messages:any[],options:any){
      llmInput={messages,options}
      return {content:'模型回复',toolCalls:[],model:'fake-chat'}
    },
  }
  let ttsInput:any
  const tts:any={
    capability:'tts',id:'fake',model:'fake-tts',available:true,
    describe:()=>description('tts','fake','fake-tts'),
    async synthesize(text:string,options:any){
      ttsInput={text,options}
      return {audio:Uint8Array.from([1,2,3,4]),mimeType:'audio/pcm'}
    },
  }
  const tracedLlm=tracedLlmProvider(llm,tracer)
  const tracedTts=tracedTtsProvider(tts,tracer)

  await tracer.runTrace('用户轮次',{text:'你好'},async()=>{
    await tracer.runSpan('引擎步骤','step',{step:1},async()=>{
      await tracedLlm.chat([{role:'user',content:'你好'}],{tools:[]})
      await tracedTts.synthesize('你好',{voice:'coral',format:'pcm'})
      return {ok:true}
    })
    return {reply:'模型回复'}
  })

  const [summary]=store.listTraces()
  assert.equal(summary.name,'用户轮次')
  assert.equal(summary.status,'ok')
  assert.equal(summary.spanCount,4)
  const detail=store.getTrace(summary.id)
  assert.ok(detail)
  assert.deepEqual(detail.spans.map(span=>span.name),['用户轮次','引擎步骤','LLM · fake','TTS · fake'])
  const step=detail.spans.find(span=>span.name==='引擎步骤')!
  const llmSpan=detail.spans.find(span=>span.kind==='generation')!
  const ttsSpan=detail.spans.find(span=>span.kind==='speech')!
  assert.equal(llmSpan.parentId,step.id)
  assert.equal(ttsSpan.parentId,step.id)
  assert.equal(llmInput.options.tools.length,0)
  assert.equal(ttsInput.text,'你好')
  assert.equal(ttsInput.options.format,'pcm')
  assert.equal(llmSpan.output.content,'模型回复')
  assert.deepEqual(ttsSpan.output,{mimeType:'audio/pcm',bytes:4})
})

test('tracer attaches later spans and TTS calls to an existing user turn', async () => {
  const db=new DatabaseSync(':memory:')
  const store=openTraceStore(db)
  const tracer=createTracer(store)
  await tracer.runTrace('用户轮次 · 后置调用',{turnId:'turn-a'},()=>({done:true}),{metadata:{turnId:'turn-a'}})
  const root=store.findRootByTurn('turn-a')
  assert.ok(root)
  await tracer.runSpanInTurn('turn-a','任务步骤','step',{taskId:'t1'},async()=>{
    await tracer.runSpan('工具 read_source','tool',{name:'read_source'},()=>({ok:true}))
    return {ok:true}
  },{metadata:{taskId:'t1'}})
  const detail=store.getTrace(root.traceId)
  assert.ok(detail)
  assert.equal(detail.spans.length,3)
  const step=detail.spans.find(span=>span.kind==='step')!
  const tool=detail.spans.find(span=>span.kind==='tool')!
  assert.equal(step.parentId,root.id)
  assert.equal(tool.parentId,step.id)
})

test('engine task steps stay under their user turn trace', async t => {
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,delayMs:2})
  t.after(()=>{engine.close();db.close()})
  await engine.submit({id:'trace-task-turn',text:'另给 Maya 写一封进展邮件，请使用示例项目资料。'})
  const end=Date.now()+4000
  while(engine.snapshot().tasks[0]?.status!=='draft' && Date.now()<end) await sleep(5)
  assert.equal(engine.snapshot().tasks[0]?.status,'draft')
  const roots=engine.traces.listTraces()
  const turn=roots.find(root=>root.name.startsWith('用户轮次'))
  assert.ok(turn)
  assert.equal(roots.some(root=>root.name.startsWith('任务步骤')),false)
  const detail=engine.traces.getTrace(turn.id)
  const step=detail?.spans.find(span=>span.kind==='step')
  assert.ok(step)
  assert.equal(step.parentId,turn.id)
  assert.ok(detail?.spans.some(span=>span.kind==='tool' && span.parentId===step?.id))
})

test('speech synthesis joins the user turn named by the request', async t => {
  const db=new DatabaseSync(':memory:')
  const store=openTraceStore(db)
  const tracer=createTracer(store)
  await tracer.runTrace('用户轮次 · 语音',{turnId:'turn-voice'},()=>({done:true}),{metadata:{turnId:'turn-voice'}})
  const root=store.findRootByTurn('turn-voice')
  assert.ok(root)
  const tts:any={
    capability:'tts',id:'fake-tts',model:'fake-tts',available:true,
    describe:()=>({capability:'tts',id:'fake-tts',label:'Fake TTS',model:'fake-tts',available:true,voices:['v']}),
    async synthesize(){
      return {audio:Uint8Array.from([1,2,3]),mimeType:'audio/mpeg'}
    },
  }
  const providers={tts:tracedTtsProvider(tts,tracer)} as any
  const server=http.createServer((req,res)=>{
    void handleVoice(req,res,new URL(req.url!,'http://127.0.0.1').pathname,{providers,trace:tracer})
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())))
  const base=`http://127.0.0.1:${(server.address() as any).port}`
  const response=await fetch(base+'/api/voice/speech',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({text:'你好',format:'mp3',voice:'v',turnId:'turn-voice'}),
  })
  assert.equal(response.status,200)
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),Uint8Array.from([1,2,3]))
  const detail=store.getTrace(root.traceId)
  const ttsSpan=detail?.spans.find(span=>span.name==='TTS · fake-tts')
  assert.ok(ttsSpan)
  assert.equal(ttsSpan.parentId,root.id)
})

test('engine turns and HTTP trace endpoints expose the recorded call tree', async t => {
  const db=new DatabaseSync(':memory:')
  const engine=createEngine({db,delayMs:2})
  const app=createDemoHttp({engine,handleVoice:async()=>false})
  await new Promise<void>(resolve=>app.server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{
    await app.close()
    engine.close()
    db.close()
  })
  const base=`http://127.0.0.1:${(app.server.address() as any).port}`

  await engine.submit({id:'trace-turn',text:'查完没？'})
  const state=await (await fetch(base+'/api/state')).json()
  assert.ok(state.traceVersion)
  const list=await (await fetch(base+'/api/traces')).json()
  assert.equal(list.traces.length,1)
  assert.equal(list.traces[0].name,'用户轮次 · 查完没？')
  assert.equal(list.traces[0].status,'ok')
  assert.ok(list.traces[0].spanCount>=1)

  const detail=await (await fetch(base+'/api/traces/'+encodeURIComponent(list.traces[0].id))).json()
  assert.equal(detail.trace.id,list.traces[0].id)
  assert.ok(detail.spans.length>=1)
  assert.equal(detail.trace.parentId,null)

  const missing=await fetch(base+'/api/traces/not-found')
  assert.equal(missing.status,404)
})

test('trace store merges roots that share a turn and prefers the user turn root', async () => {
  const db=new DatabaseSync(':memory:')
  const store=openTraceStore(db)
  const user=store.startTrace('用户轮次 · 合并显示',{text:'合并'}, {turnId:'turn-merge'})
  const step=store.startTrace('任务步骤 · 旧根',{step:1}, {turnId:'turn-merge'})
  const tool=store.startSpan({traceId:step,parentId:step,name:'工具 read_source',kind:'tool',input:{}})
  store.finishSpan(tool,{output:{ok:true}})
  store.finishSpan(step,{output:{done:true}})
  store.finishSpan(user,{output:{reply:'ok'}})

  const [summary]=store.listTraces()
  assert.equal(summary.id,user)
  assert.equal(summary.spanCount,3)
  assert.equal(store.findRootByTurn('turn-merge')?.id,user)

  const detail=store.getTrace(user)
  assert.ok(detail)
  assert.equal(detail.trace.id,user)
  const staleRoot=detail.spans.find(span=>span.name==='任务步骤 · 旧根')
  assert.ok(staleRoot)
  assert.equal(staleRoot.parentId,user)
  assert.ok(detail.spans.some(span=>span.parentId===staleRoot.id))

  const byStep=store.getTrace(step)
  assert.equal(byStep?.trace.id,user)
  assert.equal(byStep?.spans.length,3)
})
