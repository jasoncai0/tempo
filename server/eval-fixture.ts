import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createEngine } from './engine.ts'
import { createInbox } from './inbox.ts'
import { createDemoHttp } from './http.ts'

export type CaseOptions = {
  decide?: (request:{kind:string; instructions:string; input:any; signal?:AbortSignal}) => Promise<any>
  signal?: AbortSignal
}
export type Evidence = {kind:string; label:string; text:string}
export type State = ReturnType<ReturnType<typeof createEngine>['snapshot']>
export type Check = {label:string; weight:number; critical:boolean; passed:boolean; expected:string; actual:string}

const format = (value:unknown) => typeof value === 'string' ? value || '（空）' : JSON.stringify(value) ?? '（无记录）'
export function check(label:string, weight:number, critical:boolean, passed:unknown, expected:string, actual:unknown):Check {
  return {label, weight, critical, passed:Boolean(passed), expected, actual:format(actual)}
}

export function openCase({decide, signal}:CaseOptions) {
  signal?.throwIfAborted()
  const directory = mkdtempSync(join(tmpdir(),'viki-eval-'))
  const path = join(directory,'case.sqlite')
  // Local noon also makes consecutive calendar dates unambiguous near DST changes.
  const clock = new Date(2026,11,8,12)
  const actions:string[] = []
  let wake:(() => void) | undefined
  let db:DatabaseSync
  const open = () => {
    db = new DatabaseSync(path)
    return createEngine({
      db, now:() => clock.getTime(), delayMs:8, emit:() => wake?.(),
      decide:decide && (request => {
        if (!signal) return decide(request)
        signal.throwIfAborted()
        return new Promise((resolve,reject) => {
          const cancel = () => reject(signal.reason)
          signal.addEventListener('abort',cancel,{once:true})
          Promise.resolve().then(() => decide({...request,signal})).then(resolve,reject)
            .finally(() => signal.removeEventListener('abort',cancel))
        })
      })
    })
  }
  let engine:ReturnType<typeof createEngine>
  try { engine = open() }
  catch (error) { db!?.close(); rmSync(directory,{recursive:true,force:true}); throw error }
  const state = () => engine.snapshot()
  const task = (id?:string) => state().tasks.find(t => t.id === id)
  const reply = (turn:string) => state().messages.filter(m => m.role === 'assistant' && m.turnId === turn).map(m => m.text).join('\n')

  async function say(text:string, fields:object = {}) {
    signal?.throwIfAborted()
    const id = randomUUID()
    await engine.submit({id,text,mode:'manual',...fields})
    signal?.throwIfAborted()
    return id
  }
  async function action(type:string, fields:object = {}) {
    signal?.throwIfAborted()
    try {
      const result = await engine.act({type,...fields})
      actions.push(type+' '+JSON.stringify(fields))
      return result
    } catch(error) {
      actions.push(type+' '+JSON.stringify(fields)+' → '+(error as Error).message)
      throw error
    }
  }
  const working = (s:State) => s.tasks.some(t => ['queued','working','submitting','verifying'].includes(t.status))
  async function until(match:(s:State)=>boolean) {
    const end = Date.now() + (decide ? 240000 : 5000)
    for (;;) {
      signal?.throwIfAborted()
      const s = state()
      if (match(s) || !working(s)) return s
      const remaining = end - Date.now()
      if (remaining <= 0) throw new Error('等待助手状态超时：'+s.tasks.map(t => t.recipient+' '+t.status).join('、'))
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer)
          wake = undefined
          signal?.removeEventListener('abort',finish)
          resolve()
        }
        const timer = setTimeout(finish,remaining)
        wake = finish
        signal?.addEventListener('abort',finish,{once:true})
      })
    }
  }
  const settle = () => until(s => !working(s))

  async function draft(prompt:string) {
    const existing = new Set(state().tasks.map(t => t.id))
    await say(prompt)
    const s = await settle()
    return s.tasks.find(t => !existing.has(t.id))
  }

  async function withHttp<T>(work:(
    post:(path:string,body:any)=>Promise<number>,
    get:(path:string)=>Promise<{status:number;data:any}>,
    origin:string
  )=>Promise<T>) {
    const http = createDemoHttp({engine,inbox:createInbox(db),handleVoice:async()=>false})
    try {
      await new Promise<void>((resolve,reject) => {
        http.server.once('error',reject)
        http.server.listen(0,'127.0.0.1',resolve)
      })
      const address = http.server.address()
      if (!address || typeof address === 'string') throw new Error('无法创建隔离的评测服务')
      const origin='http://127.0.0.1:'+address.port
      return await work(async(path,body) => {
        const response = await fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({clientId:'case-page',...body}),signal})
        const data = await response.json()
        actions.push([path,body.type,body.approvalId,body.text,response.status,data.error].filter(Boolean).join(' '))
        return response.status
      },async path=>{
        const response=await fetch(origin+path,{signal})
        actions.push('GET '+path+' '+response.status)
        return {status:response.status,data:await response.json()}
      },origin)
    } finally { await http.close() }
  }
  function nextDay() {
    engine.close()
    db.close()
    clock.setDate(clock.getDate()+1)
    engine = open()
    actions.push(clock.toLocaleDateString('sv-SE')+' 重新打开同一临时数据库')
  }
  function evidence():Evidence[] {
    const s = state()
    const events = s.trace.filter(e => [
      'calendar.created','turn.routed','task.created','task.edited','target.bound','question.asked','question.answered',
      'observation.committed','observation.stale','step.rejected','step.failed','model.unavailable',
      'approval.requested','approval.closed','operation.submitted','mailbox.committed','receipt.rejected',
      'receipt.interrupted','receipt.unknown','receipt.accepted','memory.updated','memory.forgotten','memory.retrieved'
    ].includes(e.type)).map(e => {
      const fields = [e.intent,e.action,e.sourceId,e.taskId,e.revision && 'v'+e.revision,e.operationId].filter(Boolean)
      return '#'+e.sequence+' '+e.type+' '+e.text+' '+fields.join(' ')
    })
    return [
      {kind:'dialogue',label:'实际对话',text:s.messages.map(m => m.createdAt.slice(0,10)+' '+(m.role === 'user' ? '用户' : '助手')+' · '+m.text).join('\n') || '（无对话）'},
      ...(actions.length ? [{kind:'action',label:'评测中的操作',text:actions.join('\n')}] : []),
      {kind:'trace',label:'实际执行记录',text:events.join('\n') || '（无匹配事件）'},
      {kind:'state',label:'最终状态',text:JSON.stringify({
        tasks:s.tasks.map(t => ({id:t.id,recipient:t.recipient,revision:t.revision,status:t.status,body:t.body,sourceRefs:t.sourceRefs,memoryRefs:t.memoryRefs})),
        approvals:s.approvals.map(a => ({id:a.id,taskId:a.taskId,revision:a.revision})),
        sent:s.sent.map(m => ({recipient:m.recipient,revision:m.revision,receiptId:m.receiptId,operationId:m.operationId})),
        questions:s.questions.map(q => ({id:q.id,text:q.text})),
        memories:s.memories.filter(m => !m.example).map(m => ({id:m.id,text:m.text,revision:m.revision}))
      },null,2)}
    ]
  }
  return {
    state,task,say,reply,action,until,settle,draft,nextDay,evidence,withHttp,
    close() {
      engine.close()
      db.close()
      rmSync(directory,{recursive:true,force:true})
    }
  }
}
export type Fixture = ReturnType<typeof openCase>
