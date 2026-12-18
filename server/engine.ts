import { createHash } from 'node:crypto'
import {sendInstruction,sendAfterWriting,trustedSendInput,type SendInstruction} from './send-permission.ts'
import {isOtherAnswer,answerValue,answerAddress,relevantRows,customHint} from './clarification.ts'
import {rejectSend,directoryRequest,rereadRequest,spokenNumber,previewText,questionText,type CardChoice} from './spoken-cards.ts'
import { createTurnQueue, type TurnHint } from './dispatch.ts'
import type { DatabaseSync } from 'node:sqlite'
import { openStore, uid, type RecordData } from './engine-store.ts'
import { contacts, contactFor, canonicalNames, projectSources, toolsSpec, versions, quickRoute, validatedRoute, routePrompt, stepPrompt, composePrompt, replyReviewPrompt, makeEvidence, composeLocal, draftFraming, groundedBody } from './engine-skill.ts'

import {departurePlan, departureReply} from './departure-time.ts'
import {deliveryInquiry, deliveryReport, refusalExplanation} from './delivery-status.ts'
import {draftContent, explicitAddition, explicitBodyReplacement, isContentAnswer, isTransferAction} from './draft-content.ts'
import {openDraftDocuments,draftPresentation,readDraftRequest,draftDescription,matchDraftChoices} from './draft-presentation.ts'
import {calendarRequest,calendarPlanFromRoute,calendarQuestion,calendarAnswer,eventTimes,calendarTimeRange,calendarGuard,type CalendarPlan,type CalendarGuardEvent,type CalendarFreeSlot} from './calendar.ts'
import {createTracer,openTraceStore,type Tracer} from './trace.ts'
import type {LlmProvider} from './tempo-providers.ts'
import {runIntentAgent} from './intent-agent.ts'

type Decision = (request:{kind:string;instructions:string;input:any})=>Promise<any>
type Options = {db:DatabaseSync;decide?:Decision;emit?:()=>void;delayMs?:number;now?:()=>number;contextBudget?:number;approvalTtlMs?:number;trace?:Tracer;llm?:LlmProvider;calendarEvents?:(startAt:string,endAt:string)=>CalendarGuardEvent[];freeSlots?:(startMs:number,endMs:number,durationMinutes:number,workStart:number,workEnd:number,expand?:boolean)=>CalendarFreeSlot[]}
function problem(message:string,status=409) {
  return Object.assign(new Error(message),{status,statusCode:status})
}
const textValue=(v:any,max=4000)=>typeof v==='string'?v.trim().slice(0,max):''
function sendBinding(input:any){return {draftId:textValue(input.draftId,160),draftRevision:Number.isSafeInteger(input.draftRevision)?input.draftRevision:undefined,draftSelected:input.draftSelected===true||undefined,
  sendContextId:textValue(input.sendContextId,160),sendPermissionVersion:Number.isSafeInteger(input.sendPermissionVersion)?input.sendPermissionVersion:undefined}}
const digest=(v:any)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const taskLabel=(t:any)=>(t.recipient||'收件人待定')+' · '+t.subject
const activeStatus=(s:string)=>!['sent','cancelled','submitting','verifying'].includes(s)
const sending=(s:string)=>s==='submitting'||s==='verifying'
const day=(d:Date)=>d.toLocaleDateString('sv-SE')
const statuses:Record<string,string>={queued:'排队中',working:'正在整理资料',draft:'草稿就绪',awaiting_approval:'等待确认发送',awaiting_clarification:'等待澄清',submitting:'正在向模拟邮箱提交',verifying:'正在核实模拟邮箱的回执',sent:'已在模拟邮箱取得发送回执',failed:'发送或整理失败',cancelled:'已取消'}

export function createEngine({db,decide,emit=()=>{},delayMs=2400,now=Date.now,contextBudget=4800,approvalTtlMs=300000,trace,llm,calendarEvents,freeSlots}:Options) {
  trace ||= createTracer(openTraceStore(db,{now}))
  let sendContextId=uid('send-context'),deliveryGate=()=>true,inputGeneration=0
  const pageSendContexts=new Map<string,string>()
  const sendContextFor=(clientId?:string)=>pageSendContexts.get(clientId||'')??sendContextId
  function connect(clientId:string){
    if(clientId&&!pageSendContexts.has(clientId))pageSendContexts.set(clientId,uid('send-context'))
  }
  let closed=false, timer:ReturnType<typeof setTimeout>|undefined
  const turnQueue=createTurnQueue()
  const inFlight=new Map<string,Promise<any>>(), running=new Set<string>(), guards=new Set<string>()
  const store=openStore(db,now,()=>{if (!closed) emit()})
  const {get,all,save,stamp,tx}=store
  const draftDocuments=openDraftDocuments(db,store)
  let activeSessionId='global'
  const event=(type:string,text:string,details:any={})=>store.event(type,text,{sessionId:activeSessionId,...details})
  const sessionOf=(record:any)=>textValue(record?.sessionId,160)||'global'
  const inSession=(record:any)=>sessionOf(record)===activeSessionId
  const messages=()=>all('message').filter(inSession)
  const tasks=()=>all('task').filter(inSession)
  const pendingApprovals=()=>all('approval').filter(a=>a.status==='pending'&&inSession(a))
  const pendingQuestions=()=>all('question').filter(q=>q.status==='pending'&&inSession(q))
  const precedingMessage=db.prepare(`SELECT data FROM viki_records WHERE kind='message' AND COALESCE(json_extract(data,'$.sessionId'),'global')=? AND rowid<
    (SELECT rowid FROM viki_records WHERE kind='message' AND id=?) ORDER BY rowid DESC LIMIT 1`)
  const previousUser=db.prepare(`SELECT data FROM viki_records WHERE kind='message' AND COALESCE(json_extract(data,'$.sessionId'),'global')=? AND json_extract(data,'$.role')='user' AND rowid<
    (SELECT rowid FROM viki_records WHERE kind='message' AND id=?) ORDER BY rowid DESC LIMIT 1`)
  const meta=()=>get('meta',activeSessionId)||{id:activeSessionId,focusTaskId:null,ambiguousIds:[],watermark:0}
  const setMeta=(changes:any)=>save('meta',{...meta(),...changes,id:activeSessionId})
  function ensureMeta(id:string) {
    if(!get('meta',id)) save('meta',{id,focusTaskId:null,ambiguousIds:[],watermark:0})
  }
  const sessionTitle=(text:string)=>{
    const title=textValue(text,200).replace(/\s+/g,' ').replace(/[。！？!?，,；;：:]+$/,'')
    return title.slice(0,30)||'新会话'
  }
  function createSessionRecord(title='新会话') {
    const session=save('session',{id:uid('session'),title,titleSource:'auto',createdAt:stamp(),updatedAt:stamp(),archivedAt:null})
    ensureMeta(session.id)
    return session
  }
  function setActiveSession(id:string) {
    activeSessionId=id
    save('setting',{id:'activeSession',sessionId:id})
  }
  function initializeSessions() {
    if(!all('session').length) {
      const rows=all('message')
      const first=rows.find(m=>m.role==='user')||rows[0]
      const last=rows.at(-1)
      const createdAt=first?.createdAt||last?.createdAt||stamp()
      save('session',{id:'global',title:first?sessionTitle(first.text):'默认会话',titleSource:'auto',createdAt,updatedAt:last?.createdAt||createdAt,archivedAt:null})
    }
    for(const session of all('session')) ensureMeta(session.id)
    const stored=get('setting','activeSession')?.sessionId
    const sessions=all('session')
    let current=sessions.find(s=>s.id===stored&&!s.archivedAt)
    if(!current) current=sessions.filter(s=>!s.archivedAt).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
    if(!current) current=createSessionRecord()
    if(stored!==current.id) save('setting',{id:'activeSession',sessionId:current.id})
    activeSessionId=current.id
  }
  function touchSession(changes:any={},id=activeSessionId) {
    const session=get('session',id)
    if(session) save('session',{...session,...changes,updatedAt:stamp()})
  }
  function maybeAutoTitle(text:string) {
    const session=get('session',activeSessionId)
    if(!session||session.titleSource==='user'||messages().some(m=>m.role==='user'))return
    save('session',{...session,title:sessionTitle(text),updatedAt:stamp()})
  }
  function sessionList() {
    const bySession=new Map<string,any[]>()
    for(const message of all('message')) {
      const id=sessionOf(message)
      if(!bySession.has(id))bySession.set(id,[])
      bySession.get(id)!.push(message)
    }
    return all('session').map(session=>{
      const rows=bySession.get(session.id)||[]
      const last=rows.at(-1)
      return {...session,active:session.id===activeSessionId,messageCount:rows.length,preview:last?textValue(last.text,70):''}
    }).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))||String(b.createdAt).localeCompare(String(a.createdAt)))
  }
  const sessionBusy=()=>messages().some(m=>m.delivery==='pending')||tasks().some(t=>['queued','working','submitting','verifying'].includes(t.status))
  function sessionAction(type:string,input:any) {
    if(input.blocked||guards.size||sessionBusy())throw problem('请先完成当前发言，再切换或管理会话。')
    const id=textValue(input.sessionId,160)
    const session=id?get('session',id):undefined
    if(type==='newSession') {
      const created=createSessionRecord()
      setActiveSession(created.id)
      event('session.created','已新开会话。',{sessionId:created.id})
      return
    }
    if(type==='selectSession') {
      if(!session||session.archivedAt)throw problem('已归档的会话不能打开，请先恢复。',404)
      if(session.id===activeSessionId)return
      setActiveSession(session.id)
      event('session.selected','已切换会话。',{sessionId:session.id})
      return
    }
    if(type==='archiveSession') {
      if(!session)throw problem('没有找到会话。',404)
      if(!session.archivedAt)save('session',{...session,archivedAt:stamp(),updatedAt:stamp()})
      if(session.id===activeSessionId) {
        const next=all('session').filter(s=>!s.archivedAt).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
        const target=next||createSessionRecord()
        setActiveSession(target.id)
      }
      event('session.archived','会话已归档，可随时恢复。',{sessionId:session.id})
      return
    }
    if(type==='unarchiveSession') {
      if(!session)throw problem('没有找到会话。',404)
      save('session',{...session,archivedAt:null,updatedAt:stamp()})
      event('session.restored','会话已恢复。',{sessionId:session.id})
      return
    }
    if(type==='renameSession') {
      if(!session)throw problem('没有找到会话。',404)
      const title=textValue(input.title,120).trim()
      if(!title)throw problem('会话名称不能为空。',400)
      save('session',{...session,title:title.slice(0,60),titleSource:'user',updatedAt:stamp()})
      event('session.renamed','已更新会话名称。',{sessionId:session.id})
      return
    }
  }
  const memories=()=>all('memory').filter(m=>m.active)
  const updateTask=(t:any,fields:any)=>save('task',{...t,...fields,updatedAt:stamp()})
  const userMessage=(id:string)=>get('message',id)
  function say(text:string,details:any={}) {
    if(details.questionId && !details.speechState) details={...details,speechState:{questionId:details.questionId}}
    const message=save('message',{id:uid('reply'),role:'assistant',text,createdAt:stamp(),sessionId:activeSessionId,...details})
    touchSession()
    return message
  }
  const freeze=(t:any)=>({taskId:t.id,revision:t.revision,recipient:t.recipient,recipientEmail:t.recipientEmail,subject:t.subject,body:t.body})
  function purgeMockHistory() {
    // Earlier builds seeded a demo history row and its question/memory/version.
    // Remove those records from existing databases as well as new ones.
    db.exec("DELETE FROM viki_records WHERE json_extract(data,'$.example')=1 AND kind IN ('history','version','question','memory')")
    db.exec("DELETE FROM viki_events WHERE json_extract(data,'$.type')='session.created' AND json_extract(data,'$.text')='已建立全局对话，载入示例资料。'")
  }
  function focus(id:string|null,ids:string[]=[],turnId?:string) {
    const order=(turnId && get('message',turnId)?.arrivalSequence) || store.sequence()+1
    if(order >= (meta().focusSequence || 0)) setMeta({focusTaskId:id,ambiguousIds:ids,focusSequence:order})
  }
  function historyContext() {
    const rows=messages().filter(m=>!m.memoryId)
    const last=rows.filter(m=>m.role==='user'&&m.delivery==='done').slice(-4)
    const oldest=last[0]
    return {summary:get('summary',activeSessionId)?.summary,recent:(oldest?rows.slice(rows.findIndex(m=>m.id===oldest.id)):rows).slice(-12).map(m=>({role:m.role,text:m.text})),preferences:memories().filter(m=>m.kind!=='clarification').map(m=>({id:m.id,text:m.text,revision:m.revision}))}
  }
  function compact() {
    const done=messages().filter(m=>m.role==='user'&&m.delivery==='done')
    const start=meta().watermark
    if (done.length-start<=4 || done.slice(start).reduce((n,m)=>n+m.text.length,0)<contextBudget*.7/2) return
    const covered=done.slice(start,-4)
    // Keep references and live work only. Old answers and preference values can be
    // retrieved through their own versioned records; deletion removes injection.
    const summary={throughTurnId:covered.at(-1).id,coveredCount:done.length-4,sourceTurnIds:covered.map(m=>m.id),tasks:tasks().map(t=>({id:t.id,revision:t.revision,subject:t.subject,recipient:t.recipient,status:t.status})),openQuestionIds:pendingQuestions().map(q=>q.id)}
    save('summary',{id:activeSessionId,summary})
    setMeta({watermark:done.length-4})
    event('context.compacted','已压缩旧轮次，保留最近四轮与待决事项。',{turnId:summary.throughTurnId})
  }
  function approvalsFor(id:string) {return all('approval').filter(a=>a.taskId===id && a.status==='pending')}
  function invalidate(t:any,reason:string) {
    for (const a of approvalsFor(t.id)) save('approval',{...a,status:reason})
    if (t.status==='awaiting_approval') return updateTask(t,{status:'draft',wantsSend:false})
    return t
  }
  function suspendPreviews(rows:any[]) {
    for(const t of rows) {
      const current=invalidate(t,'pending_edit')
      if(current.wantsSend)updateTask(current,{wantsSend:false})
    }
  }
  function expire() {
    const expired=pendingApprovals().filter(a=>Date.parse(a.expiresAt)<=now())
    if (!expired.length) return
    tx(()=>{for(const a of expired) {
      const t=get('task',a.taskId)
      if(t) invalidate(t,'expired')
      say('给 '+a.recipient+' 的发送预览已过期。要发送请重新申请预览。',{taskId:a.taskId})
      event('approval.expired','发送预览已过期，请重新申请。',{taskId:a.taskId,revision:a.revision})
    }})
  }
  function permission(){return meta().sendPermission||{enabled:false,version:0,scope:'local-simulated-mailbox',sourceTurnId:null,updatedAt:null}}
  function setPermission(enabled:boolean,turnId:string){
    const value={enabled,version:permission().version+1,scope:'local-simulated-mailbox',sourceTurnId:turnId,updatedAt:stamp()}
    setMeta({sendPermission:value})
    event(enabled?'permission.granted':'permission.revoked',enabled?'用户授权本机模拟邮箱在明确要求发送时免重复确认。':'已恢复逐次确认发送。',{turnId,version:value.version,scope:value.scope})
    say(enabled?'已开启免重复确认。以后你明确要求发件时，我会把指定的邮件投递到本机模拟邮箱。':'已恢复每次发送都要确认。',{turnId})
  }
  function validateInstruction(m:any,intent:SendInstruction){
    return trustedSendInput(m,text=>{
      const other=sendInstruction(text)
      return other?.kind===intent.kind&&other.enable===intent.enable&&other.target?.toLowerCase()===intent.target?.toLowerCase()
    })
  }
  function reviewedDraft(t:any){
    if(!t?.recipientEmail||!t.body)return false
    const version=get('version',t.id+'@'+t.revision)
    return !!version&&Object.entries(freeze(t)).every(([field,value])=>version[field]===value)
  }
  function standingApplies(m:any){
    const current=permission()
    return current.enabled&&m.sendPermissionVersion===current.version&&m.sendContextId===sendContextFor(m.clientId)
  }
  const readyDrafts=()=>tasks().filter(t=>t.status==='draft'&&t.recipientEmail&&t.body)
  function currentDraftBinding(t:any,m:any){
    return t?.status==='draft'&&t.revision===m.draftRevision&&reviewedDraft(t)&&!pendingQuestions().length&&
      !pendingApprovals().length&&(m.draftSelected===true||readyDrafts().length===1)
  }
  function handleSendInstruction(m:any,intent:SendInstruction){
    const turnId=m.id,sendContextId=sendContextFor(m.clientId)
    if(m.sendContextId&&m.sendContextId!==sendContextId)return say('连接已经更新，请重新核对后提交指令。',{turnId})
    if(!validateInstruction(m,intent)||meta().lastInputId!==turnId||m.inputGeneration!==inputGeneration){
      if(m.approvalId)return readCard({approvalId:m.approvalId,label:''},turnId)
      return say('这次输入无法作为发送授权。请重新核对草稿，并用独立发言或键入指令确认。',{turnId})
    }
    if(intent.kind==='grant'||intent.kind==='revoke'){
      if(m.sendContextId!==sendContextId)return say('连接已经更新，请重新提交权限设置。',{turnId})
      return setPermission(intent.kind==='grant',turnId)
    }
    let usesPermission=intent.kind==='send'
    if(usesPermission&&!standingApplies(m))return say('发言开始时的发送权限已变化，请重新确认当前草稿。',{turnId})
    let a=m.approvalId?get('approval',m.approvalId):undefined
    if(m.approvalId&&(!a||a.status!=='pending'||Date.parse(a.expiresAt)<=now()))return readCard(undefined,turnId)
    if(a&&m.draftId&&(a.taskId!==m.draftId||a.revision!==m.draftRevision))
      return say('发送预览与当前所指草稿不一致。请重新核对要发送的版本。',{turnId})
    if(!a&&!m.draftSelected&&!openCards().length){
      const ready=readyDrafts()
      if(ready.length>1||ready.length===1&&!m.draftId){
        const prefix=ready.length>1?'当前有多封草稿。':''
        return say(prefix+'请打开要发送的草稿，或说“读一下给 '+ready[0].recipient+' 的草稿”指定收件人，听完后说“确认发送”。',{turnId})
      }
    }
    if(!a && m.draftId){
      const t=get('task',m.draftId)
      if(m.sendContextId!==sendContextId||m.sendPermissionVersion!==permission().version||!currentDraftBinding(t,m))
        return say('请先处理待确认事项，并核对要发送的草稿版本。',{turnId})
      if(intent.target&&![t.recipient,t.recipientEmail].some(x=>x?.toLowerCase()===intent.target!.toLowerCase()))return say('发送对象与刚才的草稿不同，请重新指定收件人。',{turnId})
      if(intent.kind==='confirm'){
        // A repeated confirmation must not move on to another ready draft.
        if(!m.draftSelected&&!intent.target && meta().focusTaskId && meta().focusTaskId!==t.id)
          return say('请说“确认发给 '+t.recipient+'”，或先说“读一下给 '+t.recipient+' 的草稿”，听完后再确认。',{turnId})
        usesPermission=!intent.enable&&standingApplies(m)
      }
      a=save('approval',frozenApproval(t,m.clientId,undefined,turnId))
    }
    if(!a||a.action!=='send_mail')return readDirectory(turnId,openCards(),'请先核对要发送的具体草稿或预览。')
    if(intent.target&&![a.recipient,a.recipientEmail].some(x=>x?.toLowerCase()===intent.target!.toLowerCase()))return say('收件人与所指预览不符，请重新核对。',{turnId})
    save('message',{...m,speechApprovalId:a.id,speechApprovalState:'ready',enableOnSend:intent.enable,usesSendPermission:usesPermission,
      permissionAtStage:permission().version,contextAtStage:sendContextId})
    event('approval.spoken','已绑定本轮发送指令与冻结的草稿版本。',{turnId,approvalId:a.id,taskId:a.taskId,revision:a.revision,source:m.segmentIds.length?'voice':'typed'})
  }
  function prepareForSend(t:any,m:any){
    if(!m||m.inputGeneration!==inputGeneration||!standingApplies(m)||meta().lastInputId!==m.id||!t.recipientEmail||t.contentSource?.mode==='missing'||!sendAfterWriting(m.text))return
    const source=sendAfterWriting(m.text)!.replace(/\s/g,'')
    if(!trustedSendInput(m,text=>{
      const original=sendAfterWriting(text),route=quickRoute(text,false)
      return !!original&&original.replace(/\s/g,'')===source&&route?.intent==='new'&&canonicalNames(route.recipient||'').toLowerCase()===t.recipient?.toLowerCase()
    }))return
    save('message',{...m,prepareSendTaskId:t.id,prepareState:'ready',prepareRevision:t.revision,usesSendPermission:true,permissionAtStage:permission().version,contextAtStage:sendContextFor(m.clientId)})
    event('permission.prepared','已记录这份草稿写完后发送的明确要求，等待本轮确认动作。',{turnId:m.id,taskId:t.id,revision:t.revision})
  }
  function dispatchPrepared(t:any){
    const m=userMessage(t.turnId)
    if(!m||m.prepareState!=='armed'||m.prepareSendTaskId!==t.id||t.status!=='draft')return
    if(!standingApplies(m)||meta().lastInputId!==m.id||m.prepareRevision!==t.revision||!deliveryGate()||guards.size||messages().some(x=>x.delivery==='pending')){
      tx(()=>{save('message',{...m,prepareState:'interrupted'});say('草稿已保留。输入或权限发生变化，请重新发出发送指令。',{taskId:t.id,turnId:m.id})});return
    }
    const a=tx(()=>request(t,m.id,undefined,false))
    if(a?.action==='send_mail')approve(a.id,{...m,speechApprovalId:a.id,prepareState:'consumed'})
  }
  function snapshot() {
    expire()
    return {sessionId:activeSessionId,sessions:sessionList(),sessionBusy:sessionBusy(),calendarEvents:all('calendarEvent'),mockNextFailure:meta().nextFault==='reject',sendPermission:permission(),sendContextId,sequence:store.sequence(),focusTaskId:meta().focusTaskId,guarded:guards.size>0||messages().some(m=>m.delivery==='pending'),tasks:tasks(),messages:messages().map(draftDocuments.historyMessage),questions:pendingQuestions().map(({payload,...q})=>q),approvals:pendingApprovals(),sent:all('mail'),memories:memories(),history:all('history'),trace:store.events(),summary:get('summary',activeSessionId)?.summary,decisionMode:decide?'model-assisted':'example-rules'}
  }
  function question(kind:string,text:string,choices:any[],payload:any) {
    const q=save('question',{id:uid('question'),kind,text,choices,payload,taskId:payload.taskId,turnId:payload.turnId,status:'pending',createdAt:stamp(),sessionId:activeSessionId})
    say(questionText(q),{questionId:q.id,turnId:payload.turnId,speechState:{questionId:q.id}})
    event('question.asked',text,{questionId:q.id,turnId:payload.turnId,taskId:payload.taskId})
    return q
  }
  const candidates=(rows:any[])=>rows.map(t=>({id:t.id,label:taskLabel(t),revision:t.revision}))
  function calendar(plan:CalendarPlan,turnId:string,sourceTurnId=turnId,options:{allowConflict?:boolean}={}){
    // A new calendar turn supersedes older calendar clarifications instead of
    // leaving two questions open for the same calendar flow.
    for(const stale of pendingQuestions().filter(q=>q.kind==='calendar'))save('question',{...stale,status:'superseded'})
    const missing=calendarQuestion(plan,now())
    if(missing)return question('calendar',missing.prompt,missing.choices,{plan,field:missing.field,turnId,sourceTurnId})
    if(plan.action==='query'){
      const dayStart=Date.parse(plan.date+'T00:00:00+08:00')
      const rows=all('calendarEvent').filter(r=>Date.parse(r.startAt)<dayStart+86400000&&Date.parse(r.endAt)>dayStart).sort((a,b)=>a.startAt.localeCompare(b.startAt))
      const text=rows.length?rows.map(r=>calendarTimeRange(r)+'《'+r.title+'》'+(r.description?'（'+r.description+'）':'')).join('；'):plan.date+' 没有已添加的日程。'
      return say(text,{turnId})
    }
    const times=eventTimes(plan)
    const existingById=new Map<string,CalendarGuardEvent>()
    for(const row of [...all('calendarEvent'),...(calendarEvents?.(times.startAt,times.endAt)??[])])if(row.id)existingById.set(row.id,row)
    const existing=[...existingById.values()]
    const guard=calendarGuard(plan,now(),existing,{allowConflict:options.allowConflict})
    if(guard.status==='invalid'){
      event('calendar.rejected','日程时间无效，已拒绝添加。',{turnId,sourceTurnId,reason:guard.reason})
      return say('这个日程的时间无效：'+guard.reason+'。没有加入日历，请告诉我正确的时间。',{turnId})
    }
    if(guard.status==='past'){
      event('calendar.rejected','已拒绝过期日程。',{turnId,sourceTurnId,startAt:guard.startAt,endAt:guard.endAt})
      return say('这个时间已经过去了：'+calendarTimeRange(guard)+'（上海时间）。没有加入日历，请告诉我新的时间。',{turnId})
    }
    if(guard.status==='duplicate'){
      event('calendar.duplicate','检测到重复日程，已提醒且未重复添加。',{turnId,sourceTurnId,calendarEventId:guard.event.id,title:guard.event.title,startAt:guard.startAt,endAt:guard.endAt})
      return say('已经有相同日程：《'+guard.event.title+'》'+calendarTimeRange(guard)+'（上海时间）。没有重复添加。',{turnId})
    }
    if(guard.status==='conflict'){
      if(plan.action==='recommend'){
        event('calendar.recommended-unavailable','推荐的空闲时段刚刚被占用，等待重新查询。',{turnId,sourceTurnId,startAt:guard.startAt,endAt:guard.endAt})
        return say('这个空闲时段刚刚被占用了，没有添加日程。请再告诉我一次，我重新查询空闲时间。',{turnId})
      }
      const conflicts=guard.conflicts.slice(0,3)
      const listing=conflicts.map(row=>calendarTimeRange(row)+'《'+row.title+'》'+(row.description?'（'+row.description+'）':'')).join('；')
      const text='这个时间与已有日程冲突：'+listing+'。仍然要添加吗？'
      event('calendar.conflict','检测到日程冲突，等待用户确认。',{turnId,sourceTurnId,startAt:guard.startAt,endAt:guard.endAt,conflicts:conflicts.map(row=>({id:row.id,title:row.title,startAt:row.startAt,endAt:row.endAt}))})
      return question('calendar',text,[{id:'calendar-keep',label:'仍然添加',value:'keep'},{id:'calendar-cancel',label:'取消',value:'cancel'}],{plan,field:'conflict',turnId,sourceTurnId})
    }
    if(plan.action==='recommend'){
      const text='建议安排在 '+calendarTimeRange(guard)+'（上海时间）。《'+plan.title+'》'+(plan.description?'，内容：'+plan.description:'')+'。这个时段当前空闲，确认安排吗？'
      event('calendar.recommended','已推荐空闲时段，等待用户确认。',{turnId,sourceTurnId,title:plan.title,startAt:guard.startAt,endAt:guard.endAt})
      return question('calendar',text,[{id:'calendar-confirm',label:'确认安排',value:'confirm'},{id:'calendar-cancel',label:'取消',value:'cancel'}],{plan,field:'recommend',turnId,sourceTurnId})
    }
    const operationId='calendar-'+sourceTurnId
    const stored=save('calendarEvent',{id:operationId,operationId,title:plan.title,description:plan.description||'',startAt:guard.startAt,endAt:guard.endAt,timeZone:times.timeZone,defaultDuration:times.defaultDuration,turnId,sourceTurnId,createdAt:stamp()})
    const row=get('calendarEvent',stored.id)!
    const details={calendarEventId:row.id,operationId,turnId,sourceTurnId}
    event('calendar.created','已添加本地日历日程。',details)
    return say('已添加到本地日历：《'+row.title+'》'+(row.description?'（内容：'+row.description+'）':'')+'，'+calendarTimeRange(row)+'（上海时间）。'+(row.defaultDuration?'默认时长为 30 分钟。':''),details)
  }
  function answerCalendar(q:any,raw:string,turnId:string,choice?:any){
    const {plan,field,sourceTurnId}=q.payload
    if(field==='conflict'){
      const decision=String(choice?.value||choice?.label||raw).trim()
      if(/^(?:仍然添加|还是添加|继续添加|照常添加|仍然|还是|继续|照常|保持|确认|添加|加上|keep)(?:$|[\s，,。！!；;：:])/i.test(decision)){
        rememberChoice(q,choice||{id:'custom',label:raw},raw,turnId,!choice)
        return calendar(plan,turnId,sourceTurnId,{allowConflict:true})
      }
      if(/^(?:不要添加|不添加|不加入|不加|取消|算了|不要|放弃|cancel)(?:$|[\s，,。！!；;：:])/i.test(decision)){
        rememberChoice(q,choice||{id:'custom',label:raw},raw,turnId,!choice)
        return say('已取消，这个日程没有加入日历。',{turnId})
      }
      return say(q.text,{turnId,questionId:q.id})
    }
    if(field==='recommend'){
      const decision=String(choice?.value||choice?.label||raw).trim()
      if(/^(?:确认安排|确认|添加|加上|安排|confirm)(?:$|[\s，,。！!；;：:])/i.test(decision)){
        rememberChoice(q,choice||{id:'custom',label:raw},raw,turnId,!choice)
        return calendar({...plan,action:'add'},turnId,sourceTurnId)
      }
      if(/^(?:取消|算了|不要|不添加|放弃|cancel)(?:$|[\s，,。！!；;：:])/i.test(decision)){
        rememberChoice(q,choice||{id:'custom',label:raw},raw,turnId,!choice)
        return say('已取消，这个日程没有加入日历。',{turnId})
      }
      return say(q.text,{turnId,questionId:q.id})
    }
    const next=calendarAnswer(plan,field,choice?.value||raw,now())
    if(!next)return say(q.text,{turnId,questionId:q.id})
    rememberChoice(q,choice||{id:'custom',label:raw},raw,turnId,!choice)
    return calendar(next,turnId,sourceTurnId)
  }
  function readDraft(taskId:string,revision:number,turnId:string){
    const version=draftDocuments.version(taskId,revision)
    if(!version)return say('此版本正文暂不可用。',{taskId,revision,turnId})
    const {text,...fields}=draftPresentation(version,true)
    return say(text,{taskId,revision,turnId,...fields})
  }
  function requestDraftRead(query:ReturnType<typeof draftDescription>,turnId:string){
    const available=draftDocuments.choices(query.revision)
    if(!available.length)return say(query.revision===undefined?'目前没有可朗读的草稿。':'此版本正文暂不可用。',{turnId})
    const matched=matchDraftChoices(query.target,available)
    if(matched.length===1)return readDraft(matched[0].id,matched[0].revision,turnId)
    const choices=matched.length?matched:available
    const prompt=query.target&&!matched.length?'没有找到指定的草稿版本。':''
    return question('draftRead',prompt+'你想朗读哪封草稿？请指定收件人、主题或版本。',choices,{turnId})
  }
  function askTarget(rows:any[],route:any,turnId:string) {
    if (!rows.length) {say('还没有找到对应的可操作草稿。可以告诉我收件人或主题。',{turnId});return}
    if(route.intent==='edit'||route.intent==='reference')suspendPreviews(rows)
    return question('target','你指的是哪封邮件？'+rows.map(taskLabel).join('，还是')+'？',candidates(rows),{route,turnId})
  }
  const match=(rows:any[],key:string)=>rows.filter(t=>key===t.id||t.recipient?.toLowerCase()===key.toLowerCase()||t.subject===key||taskLabel(t)===key)
  function target(route:any, turnId:string) {
    const readable=route.intent==='status'||route.intent==='focus'
    const rows=tasks().filter(t=>(readable||activeStatus(t.status)||sending(t.status))&&
      (!route.targetRecipient||match([t],route.targetRecipient).length||t.recipientEmail===route.targetRecipient))
    let selected:any
    if(!route.target && route.editSourceIds?.length) {
      const {editSourceIds,...edit}=route
      askTarget(rows.filter(t=>editSourceIds.includes(t.id)),edit,turnId)
      return
    }
    if(route.target) {
      const key=canonicalNames(textValue(route.target,150))
      const convention=memories().find(m=>m.kind==='convention'&&m.alias===key)
      let matches=match(rows,key)
      if(!matches.length || convention) {
        const related=rows.filter(t=>key && t.subject.replace(/\s/g,'').includes(key))
        matches=convention?related.filter(t=>t.subject.includes(convention.project)):related
        if(!matches.length && convention) matches=related
      }
      if(!matches.length && readable) matches=match(all('history'),key)
      if(convention) event('memory.retrieved','已按项目约定查找目标。',{turnId,memoryId:convention.id,revision:convention.revision})
      if(matches.length===1) selected=matches[0]
      else {askTarget(matches,route,turnId);return}
    } else {
      const {ambiguousIds,focusTaskId}=meta()
      const ambiguous=rows.filter(t=>ambiguousIds.includes(t.id))
      if(ambiguous.length>1) {askTarget(ambiguous,route,turnId);return}
      selected=rows.find(t=>t.id===focusTaskId)
      if(!selected && rows.length===1) selected=rows[0]
      if(!selected) {askTarget(rows,route,turnId);return}
    }
    focus(selected.id,[],turnId)
    return selected
  }
  function taskFacts(t:any) {return {taskId:t.id,turnId:t.turnId,revision:t.revision}}
  const currentPreferences=()=>memories().filter(m=>m.kind==='preference'||m.kind==='convention')
  const preferenceScope=(text:string)=>text.match(/周报|邀请|复盘|进展邮件|进度邮件/)?.[0]?.replace('进度','进展')||'邮件'
  function taskPreferences(subject:string) {
    // Older records used the generic scope even when their original text explicitly named a report.
    const scope=(m:any)=>preferenceScope(m.text)
    return currentPreferences().filter(m=>m.kind==='preference' && (scope(m)==='邮件'||subject.includes(scope(m))))
      .sort((a,b)=>Number(scope(a)!=='邮件')-Number(scope(b)!=='邮件'))
  }
  function contentFields(contentSource:ReturnType<typeof draftContent>,originTurnId:string) {
    const documents=contentSource.mode==='atlas' ? projectSources(now()) : []
    return {contentSource:{...contentSource,originTurnId},documents,totalSources:documents.length,sources:[],readCount:0,
      listed:!documents.length,progress:0,status:contentSource.mode==='missing'?'awaiting_clarification':'queued'}
  }
  function askContent(t:any,turnId:string) {
    return question('content',(t.recipient?'给 '+t.recipient+' 的这封邮件':'这封邮件')+'具体要写什么？可以直接说想让对方知道的事。',[
      {id:'provide-content',label:'我来提供正文要点'},{id:'use-atlas',label:'使用 Atlas 示例项目资料'}
    ],{taskId:t.id,revision:t.revision,turnId})
  }
  function finishContent(q:any,raw:string,turnId:string,useAtlas:boolean,_fromCard=false) {
    const task=get('task',q.taskId)
    if(!task || task.status!=='awaiting_clarification' || task.revision!==q.payload?.revision)throw problem('草稿版本已经变化，请回答当前的内容问题。')
    const content=useAtlas ? {mode:'atlas' as const,facts:[]} : draftContent(raw,{answer:true})
    if(content.mode==='missing' || (!useAtlas && isTransferAction(raw)))return clarifyAgain(q,turnId,'请提供想让收件人读到的具体内容。')
    const fields=contentFields(content,turnId)
    const updated=updateTask(task,{...fields,turnId,subject:task.subject==='邮件' && content.subject ? content.subject:task.subject})
    rememberChoice(q,{id:useAtlas?'use-atlas':'user-content',label:useAtlas?'使用 Atlas 示例项目资料':content.facts.join(' '),revision:updated.revision},raw,turnId,!useAtlas)
    say(useAtlas?'我会按你选择的 Atlas 示例资料准备草稿。':'我会按你刚提供的内容准备草稿。',taskFacts(updated))
    event('content.confirmed','已绑定本次草稿的正文依据。',{...taskFacts(updated),originTurnId:turnId,mode:content.mode})
    return updated
  }
  function newTask(route:any,turnId:string) {
    const recipient=textValue(route.recipient,140)
    if((recipient==='小林'||recipient==='晓琳')&&!route.resolvedContact) {
      return question('contact','你指的是哪位联系人？',contacts.slice(2).map(c=>({id:c.email,label:c.name+' · '+c.email})),{route:{...route,originTurnId:route.originTurnId||turnId},turnId})
    }
    const person=contactFor(recipient)
    const originTurnId=route.originTurnId||turnId
    const sourceText=userMessage(originTurnId)?.text||''
    const content=draftContent(sendAfterWriting(sourceText)||sourceText)
    const fields=contentFields(content,originTurnId)
    const subject=content.subject || (route.subject && /周报|邀请|复盘|进展|风险/.test(sourceText)?textValue(route.subject,150):'邮件')
    const preferences=taskPreferences(subject)
    const preferredStyle=preferences.filter(m=>m.category==='style').at(-1)?.text||''
    const preferredScope=preferences.filter(m=>m.category==='scope').at(-1)?.text||''
    const t=save('task',{id:uid('task'),turnId,sessionId:activeSessionId,recipient:person?.name||recipient,recipientEmail:person?.email||(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)?recipient:''),subject,body:'',revision:1,sourceRefs:[],...fields,scope:route.scope==='risk'||(!route.scope&&preferredScope.includes('风险'))?'risk':'all',style:route.style||(/简短|简洁|短些/.test(preferredStyle)?'short':/详细/.test(preferredStyle)?'detailed':'normal'),requirement:route.requirement||'',excerpts:[],additions:[],wantsSend:route.requestSend===true,createdAt:stamp(),updatedAt:stamp(),memoryRefs:preferences.map(m=>({id:m.id,revision:m.revision,questionId:m.questionId}))})
    focus(t.id,[],turnId)
    if(turnId===originTurnId)prepareForSend(t,userMessage(turnId))
    if(content.mode==='missing')askContent(t,turnId)
    else say('我来准备'+(t.recipient?'给 '+t.recipient+' 的':'这封')+subject+(content.mode==='atlas'?'，先查项目资料。':'，按你提供的内容起草。'),taskFacts(t))
    event('task.created','已登记新的邮件任务及其正文依据。',{...taskFacts(t),contentMode:content.mode,originTurnId,memoryRefs:t.memoryRefs})
    return t
  }
  function frozenApproval(t:any,clientId?:string,reuseId?:string,boundTurnId?:string){
    const frozen=freeze(t)
    return {id:uid('approval'),...frozen,action:'send_mail',clientId,sessionId:activeSessionId,userId:'local',draftVersion:t.revision,
      operationId:reuseId||t.reusableOperationId||uid('op'),fingerprint:digest(frozen),createdAt:stamp(),expiresAt:new Date(now()+approvalTtlMs).toISOString(),
      status:boundTurnId?'bound':'pending',boundTurnId}
  }
  function request(t:any,turnId?:string,reuseId?:string,announce=true,clientId=turnId?userMessage(turnId)?.clientId:undefined) {
    if (!t || !activeStatus(t.status)) throw problem('这封邮件当前不能申请发送。')
    const pendingEdit=pendingQuestions().find(q=>
      (q.taskId===t.id && ['source','contact','content'].includes(q.kind)) ||
      (q.kind==='targetRecipient' && q.choices.some(c=>c.id===t.id)) ||
      (q.kind==='target' && ['edit','reference'].includes(q.payload?.route?.intent) && q.choices.some(c=>c.id===t.id)))
    if(pendingEdit) {
      if(turnId) say('这项修改还有问题待确认。'+questionText(pendingEdit),{taskId:t.id,turnId,questionId:pendingEdit.id,speechState:{questionId:pendingEdit.id}})
      return pendingEdit
    }
    if(t.status==='awaiting_approval') {
      const a=approvalsFor(t.id)[0]
      if(announce&&a&&turnId)readCard({approvalId:a.id,label:''},turnId)
      return a
    }
    if(t.status==='queued'||t.status==='working') {
      updateTask(t,{wantsSend:true,sendRequesterId:clientId}); say('草稿还在整理，准备好后会显示预览。',{taskId:t.id,turnId});return
    }
    if(!t.body) throw problem('草稿尚未就绪。')
    if(!t.recipientEmail) {
      const q=pendingQuestions().find(q=>q.kind==='recipient'&&q.taskId===t.id)
      if(q)return q
      updateTask(t,{status:'awaiting_clarification',wantsSend:true,sendRequesterId:clientId})
      return question('recipient','请确认这封邮件的收件人。',contacts.map(c=>({id:c.email,label:c.name+' · '+c.email})),{taskId:t.id,revision:t.revision,turnId})
    }
    const a=save('approval',frozenApproval(t,clientId,reuseId))
    updateTask(t,{status:'awaiting_approval',wantsSend:false,sendRequesterId:undefined,reusableOperationId:null})
    if(announce)readCard({approvalId:a.id,label:''},turnId||t.turnId)
    event('approval.requested',announce?'已展示冻结的草稿预览。':'已冻结本次投递的草稿版本。',{
      ...taskFacts(t),turnId:turnId??t.turnId,clientId,approvalId:a.id,operationId:a.operationId})
    return a
  }
  function edit(t:any,r:any,turnId:string) {
    if (sending(t.status)) {
      updateTask(t,{deferredEdits:[...(t.deferredEdits||[]),{route:r,turnId}]})
      say('上一版正在核实回执，已记录这次修改。',{taskId:t.id,turnId,speechState:{tasks:[spokenTask(t)]}});return
    }
    if (!activeStatus(t.status)) {say('这封邮件已经结束，可以另起一封草稿。',{taskId:t.id,turnId});return}
    const recipient=textValue(r.recipient,140)
    const needsContact=recipient ? (recipient==='小林'||recipient==='晓琳')&&!r.resolvedContact : Boolean(t.needsContact)
    const person=contactFor(recipient)
    const originTurnId=r.originTurnId||turnId
    const original=userMessage(originTurnId)?.text||''
    const replacement=r.replaceBody?explicitBodyReplacement(original):undefined
    const addition=replacement?undefined:explicitAddition(original)
    const hasEdit=recipient || r.subject || r.style || r.scope || addition || r.sourceRef
    if((replacement && !replacement.body) || (!replacement && !hasEdit)){
      suspendPreviews([t])
      say('请提供要替换的完整正文，或说明要改哪一项。',{taskId:t.id,turnId})
      return
    }
    const pendingBody=t.verbatimBody && ['queued','working','awaiting_clarification'].includes(t.status) && t.contentSource?.facts[0]
    if(replacement && !hasEdit && (t.body===replacement.body || pendingBody===replacement.body)){
      suspendPreviews([t])
      say(t.body===replacement.body?'当前草稿已使用这段正文。':'这段正文正在处理中。',{taskId:t.id,turnId})
      return
    }
    const verbatimBody=replacement?true:Boolean(t.verbatimBody&&!addition&&!r.sourceRef&&!r.style&&!r.scope)
    const changed:any={turnId,revision:t.revision+1,status:needsContact?'awaiting_clarification':'queued',needsContact,body:'',progress:Math.min(t.progress,80),wantsSend:false,reusableOperationId:null,noProgress:0,verbatimBody}
    if(recipient) Object.assign(changed,{recipient:person?.name||recipient,recipientEmail:needsContact?'':person?.email||(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)?recipient:'')})
    if(r.subject) changed.subject=textValue(r.subject,150)
    if(r.scope==='risk'||r.scope==='all') changed.scope=r.scope
    if(r.style==='short'||r.style==='detailed') changed.style=r.style
    if(addition)changed.additions=[...t.additions,addition]
    if(replacement) {
      Object.assign(changed,contentFields({mode:'user',facts:[replacement.body]},originTurnId),{additions:[],excerpts:[],sourceRefs:[],requirement:''})
      if(needsContact)changed.status='awaiting_clarification'
    }
    if(r.requirement) changed.requirement=textValue(r.requirement)
    if(r.sourceRef) {changed.sourceRefs=[...t.sourceRefs,r.sourceRef];changed.excerpts=[...new Set([...t.excerpts,r.excerpt])]}
    invalidate(t,'superseded')
    for (const q of pendingQuestions().filter(q=>['recipient','contact','content'].includes(q.kind)&&q.taskId===t.id)) save('question',{...q,status:'superseded'})
    const stillMissing=(changed.contentSource||t.contentSource)?.mode==='missing' && !r.sourceRef
    if(stillMissing)changed.status='awaiting_clarification'
    if(r.sourceRef && t.contentSource?.mode==='missing')Object.assign(changed,{...contentFields({mode:'user',facts:[]},turnId),sourceRefs:[r.sourceRef],excerpts:[r.excerpt]})
    const updated=updateTask(t,changed)
    focus(t.id,[],turnId)
    if(needsContact) question('contact','请确认新收件人。',contacts.slice(2).map(c=>({id:c.email,label:c.name+' · '+c.email})),{taskId:t.id,revision:updated.revision,route:{intent:'edit',target:t.id},turnId})
    else if(stillMissing)askContent(updated,turnId)
    else say('正在修改给 '+(updated.recipient||'待确认收件人')+' 的草稿，版本 v'+updated.revision+'。',taskFacts(updated))
    event('task.edited','已更新要求，旧审批失效。',{...taskFacts(updated),sourceRefs:updated.sourceRefs})
    return updated
  }
  function reference(t:any,r:any,turnId:string,choice?:any) {
    let src
    if(choice) src=get('version',choice.id+'@'+choice.revision)
    else {
      let rows=[...all('history'),...tasks()].filter(x=>x.id!==t.id&&x.body)
      if(r.source) rows=match(rows,textValue(r.source,150))
      if(r.sourceWhen==='yesterday') {
        const date=new Date(now()); date.setDate(date.getDate()-1)
        rows=rows.filter(s=>day(new Date(s.createdAt))===day(date))
      }
      if(rows.length>1) {
        suspendPreviews([t])
        return question('source','要引用哪封邮件中的内容？',candidates(rows),{taskId:t.id,revision:t.revision,route:r,turnId})
      }
      src=rows[0]
    }
    const topic=textValue(r.sourceTopic,100)
    const sentences=src?.body.split(/(?<=[。！？.!?])|\n+/).map(s=>s.trim()).filter(Boolean)||[]
    const pattern=/风险|延期/.test(topic)?/翻译审校.*两天|延期风险/:/预算|金额/.test(topic)?/预算|金额/:null
    const excerpt=sentences.find(s=>pattern?pattern.test(s):topic&&s.includes(topic))
    if(!src||!excerpt) {say('在匹配的旧稿中没有找到这项内容，草稿保持当前版本。',{turnId,taskId:t.id});return}
    const id=src.taskId||src.id
    return edit(t,{sourceRef:{id,revision:src.revision},excerpt},turnId)
  }
  function putPreference(text:string,turnId:string,id?:string) {
    const category=/简短|短些|详细|长一点|简洁/.test(text)?'style':/风险/.test(text)?'scope':'project'
    const kind=category==='project'?'convention':'preference'
    const old=id?get('memory',id):currentPreferences().find(m=>m.category===category && preferenceScope(m.text)===preferenceScope(text))
    if(id&&!old?.active) throw problem('这条记忆已失效。')
    const alias=text.match(/(?:我说|提到|说到)([^，。,:：]{1,30})[，,:： ]*(?:就)?是?指/)?.[1]?.trim()
    const project=text.match(/(?:是指|就是指|指)\s*([A-Za-z][\w-]*)/)?.[1]
    const m=save('memory',{...old,id:old?.id||uid('memory'),kind,scope:kind==='convention'?(alias||'项目周报'):preferenceScope(text),alias,project,category,text,turnId,confirmed:true,active:true,revision:(old?.revision||0)+1,createdAt:old?.createdAt||stamp(),updatedAt:stamp()})
    save('memoryVersion',{...m,id:m.id+'@'+m.revision,memoryId:m.id})
    event('memory.updated','已保存用户明确确认的约定。',{memoryId:m.id,revision:m.revision,turnId})
    return m
  }
  function forget(id:string,turnId?:string) {
    const m=get('memory',id)
    if(!m?.active) throw problem('没有找到这条有效记忆。')
    save('memory',{...m,active:false,revision:m.revision+1,updatedAt:stamp()})
    event('memory.forgotten','已从后续检索中移除该记忆。',{memoryId:id,turnId})
  }
  function rememberChoice(q:any,choice:any,raw:string,turnId:string,custom=false) {
    const text=q.text+' 当时选择了 '+choice.label+(choice.revision?' v'+choice.revision:'')+'。'
    const turn=userMessage(turnId)
    const cardEntry=turn?.answerMode==='custom'||(turn?.intent==='choose'&&!turn?.submitMode)
    const answerSource=turn?.segmentIds?.length?'voice':cardEntry?'card':'text'
    const m=save('memory',{id:uid('memory'),kind:'clarification',answerSource,answerMode:custom||turn?.answerMode==='custom'?'custom':'choice',sourceQuestionId:q.payload?.sourceQuestionId,sourceQuestionText:q.payload?.sourceQuestionId&&get('question',q.payload.sourceQuestionId)?.text,sourceAnswer:q.payload?.originalAnswer,scope:q.id,text,questionId:q.id,questionText:q.text,choices:q.choices,turnId,sourceTurnId:q.turnId,selectedId:choice.id,selectedRevision:choice.revision,originalAnswer:raw,confirmed:true,active:true,revision:1,createdAt:stamp(),updatedAt:stamp()})
    save('question',{...q,status:'answered',answerTurnId:turnId,choiceId:choice.id,memoryId:m.id})
    event('question.answered','已绑定当时的问题、选项顺序与版本。',{turnId,questionId:q.id,selectedId:choice.id,selectedRevision:choice.revision,memoryId:m.id})
  }
  function choose(q:any,choiceId:string,raw:string,turnId:string,custom?:any) {
    if(!q||q.status!=='pending') throw problem('这个问题已经处理。')
    const choice=custom||q.choices.find(c=>c.id===choiceId)
    if(!choice) throw problem('选项不属于这个问题。',400)
    const p=q.payload||{}
    if(q.kind==='calendar')return answerCalendar(q,raw,turnId,choice)
    if(q.kind==='content'){
      if(choice.id==='provide-content')return clarifyAgain(q,turnId)
      if(choice.id==='use-atlas')return finishContent(q,raw,turnId,true)
      throw problem('这个选项不属于当前的内容问题。')
    }
    if(['contact','recipient','source'].includes(q.kind) && p.revision && get('task',q.taskId)?.revision!==p.revision) throw problem('这张问题卡绑定的草稿已经更新，请回答当前问题。')
    if(q.kind==='targetRecipient'&&choice.id!=='new-draft'&&choice.revision!==get('task',choice.id)?.revision)return clarifyAgain(q,turnId,'这封草稿的版本已经更新。请重新指定要更改的草稿。')
    if(q.kind==='memory' && (!get('memory',choice.id)?.active||get('memory',choice.id)?.revision!==choice.revision))return clarifyAgain(q,turnId,'这条记忆已经更新。')
    if(q.kind==='target' && choice.revision!==get('task',choice.id)?.revision) {
      save('question',{...q,status:'superseded'})
      say('候选草稿已经更新，请核对新版本。',{turnId})
      const rows=q.choices.map(c=>get('task',c.id)).filter(Boolean)
      return askTarget(rows,p.route,turnId)
    }
    rememberChoice(q,choice,raw,turnId,Boolean(custom))
    switch(q.kind) {
      case 'draftRead':return readDraft(choice.id,choice.revision,turnId)
      case 'contact': return apply({...p.route,recipient:contactFor(choice.id)?.name||choice.id,resolvedContact:true},raw,turnId)
      case 'recipient': {
        const t=get('task',q.taskId)
        if(!t||t.revision!==p.revision) return say('草稿版本已更新，请重新申请发送。',{turnId})
        const updated=edit(t,{recipient:contactFor(choice.id)?.name||choice.id,resolvedContact:true},turnId)
        if(updated?.id && t.wantsSend) updateTask(updated,{wantsSend:true,sendRequesterId:userMessage(turnId)?.clientId})
        return
      }
      case 'targetRecipient': {
        if(choice.id==='new-draft')return newTask({recipient:p.address,subject:p.route?.subject||'项目进展邮件',requestSend:false},turnId)
        const t=get('task',choice.id)
        if(!t||!activeStatus(t.status))throw problem('选中的草稿已经结束。')
        const revised=edit(t,{...p.route,recipient:p.address,resolvedContact:true},turnId)
        if(p.route.intent==='send'&&revised?.id)updateTask(revised,{wantsSend:true,sendRequesterId:userMessage(turnId)?.clientId})
        return revised
      }
      case 'target': return apply({...p.route,target:choice.id},raw,turnId)
      case 'source': {
        const t=get('task',p.taskId)
        if(t) return reference(t,p.route,turnId,choice)
        break
      }
      case 'habit':
        if(choice.id==='yes') putPreference(p.memoryText,turnId)
        return say(choice.id==='yes'?'已记住，以后的周报默认只看风险。':'好的，这次的选择只用于本次。',{turnId})
      case 'memory':
        if(p.action==='forget') forget(choice.id,turnId)
        else putPreference(p.text,turnId,choice.id)
        return say('记忆已更新。',{turnId})
    }
  }
  function byAnswer(q:any,raw:string,choiceId?:string) {
    const number=spokenNumber(raw)
    if(number!==undefined)return q.choices[number-1]
    if(q.kind==='content'){
      const answer=raw.trim().replace(/[。！!\s]+$/,'')
      if(/^(?:请|就|我想|我选)?(?:使用|用|采用)\s*Atlas\s*(?:的)?(?:示例)?(?:项目)?资料$/i.test(answer))return q.choices.find(c=>c.id==='use-atlas')
      if(/^(?:我来|自己|我自己)(?:提供|说|写)(?:正文)?(?:要点|内容|正文)$/.test(answer))return q.choices.find(c=>c.id==='provide-content')
      return
    }
    if(q.kind==='habit') {
      const answer=raw.trim().replace(/[。！!\s]+$/u,'')
      if(/^(是|是的|可以|好|好的|好啊|同意|设为默认|就这么办|yes)$/i.test(answer))return q.choices.find(c=>c.id==='yes')
      if(/^(不|不用|不要|不是|不同意|不了|仅这次|只限这次|这次就好)$/.test(answer))return q.choices.find(c=>c.id==='no')
      return
    }
    if(/(?:别选|不要选|不选|不是第|不确定|还没想好)/.test(raw))return
    if(choiceId) return q.choices.find(c=>c.id===choiceId)
    const numeral=raw.match(/第([一二三四五六七八九十]|\d+)/)?.[1]
    if(numeral) return q.choices[(Number(numeral)||'一二三四五六七八九十'.indexOf(numeral)+1)-1]
    const exact=q.choices.filter(c=>raw.includes(c.id)||raw.includes(c.label)||raw.includes(c.label.split(' · ')[0]))
    if(exact.length===1)return exact[0]
  }
  function clarifyAgain(q:any,turnId:string,prefix='') {
    const hint=q.kind==='draftRead'?'请指定要朗读的草稿收件人、主题或选项号。':customHint(q.kind)
    return say(prefix+hint,{turnId,questionId:q.id,speechState:{questionId:q.id}})
  }
  function answerQuestion(q:any,raw:string,turnId:string){
    if(!q||q.status!=='pending')return readCard(undefined,turnId)
    const value=answerValue(raw),p=q.payload||{}
    if(q.kind==='calendar'){
      const num=spokenNumber(value),choice=num!==undefined?q.choices[num-1]:q.choices.find(c=>c.label===value)
      return answerCalendar(q,value,turnId,choice)
    }
    const address=answerAddress(raw)
    if(!value)return clarifyAgain(q,turnId)
    if(q.kind==='draftRead'){
      const index=spokenNumber(value)
      const query=draftDescription(value)
      const matches=index===undefined?matchDraftChoices(query.target,q.choices.filter(c=>query.revision===undefined||query.revision===c.revision)):[q.choices[index-1]].filter(Boolean)
      return matches.length===1?choose(q,matches[0].id,raw,turnId):clarifyAgain(q,turnId)
    }
    const indexed=byAnswer(q,value)
    const frozenLookup=['source','target','memory'].includes(q.kind)
    const exact=!!indexed && [indexed.id,indexed.label].some(s=>s.toLowerCase()===value.toLowerCase())
    const contactQuestion=q.kind==='contact'||q.kind==='recipient'
    const person=value.replace(/^给\s*/,'').toLowerCase()
    const namedChoice=indexed&&[indexed.id,indexed.label,indexed.label.split(' · ')[0]].some(s=>s.toLowerCase()===person)
    if(indexed && (!contactQuestion||spokenNumber(value)!==undefined||namedChoice||!!address) && (!frozenLookup||spokenNumber(value)!==undefined||exact) && (!address||indexed.id.toLowerCase()===address.toLowerCase()))return choose(q,indexed.id,raw,turnId)
    if(q.kind==='content'){
      if(isTransferAction(raw))return clarifyAgain(q,turnId,'我不能办理转账。')
      const fromCard=userMessage(turnId)?.answerMode==='custom'||isOtherAnswer(raw)
      if(!isContentAnswer(raw) && (!fromCard||quickRoute(raw,false)||/[?？]$/.test(raw)))return clarifyAgain(q,turnId)
      return finishContent(q,raw,turnId,false,fromCard)
    }
    if(q.kind==='contact'||q.kind==='recipient') {
      const email=address,known=email&&contactFor(email)
      if(!email)return clarifyAgain(q,turnId,'还不能确定收件人的地址。')
      const result=choose(q,email,raw,turnId,{id:email,label:known?.name?known.name+' · '+email:email})
      say('收件人已确定为 '+email+'。',{turnId})
      return result
    }
    if(q.kind==='habit') {
      if(/仅(?:限)?这次|只(?:限|要|想)?这次|不(?:想|要)?设为默认/.test(value))return choose(q,'no',raw,turnId)
      if(/以后|今后|默认/.test(value) && /周报/.test(value) && /简短|简洁|详细|只(?:看|写)风险/.test(value)) {
        const memory=putPreference(value,turnId)
        rememberChoice(q,{id:memory.id,label:value,revision:memory.revision},raw,turnId,true)
        return say('已记住这项周报偏好。'+value,{turnId,memoryId:memory.id})
      }
      return clarifyAgain(q,turnId)
    }
    if(q.kind==='targetRecipient') {
      if(/^(?:另起一封|新建|另建|重新起草|新起草)(?:一封|一个|新的)?(?:邮件|草稿)?$/.test(value))return choose(q,'new-draft',raw,turnId)
      const picked=relevantRows(raw,tasks().filter(t=>q.choices.some(c=>c.id===t.id)))
      return picked.length===1?choose(q,picked[0].id,raw,turnId):clarifyAgain(q,turnId)
    }
    let rows:any[]
    if(q.kind==='source') {
      rows=[...all('history'),...tasks()].filter(t=>t.id!==q.taskId&&t.body)
      if(p.route?.sourceWhen==='yesterday'){
        const yesterday=new Date(now());yesterday.setDate(yesterday.getDate()-1)
        rows=rows.filter(t=>day(new Date(t.createdAt))===day(yesterday))
      }
    }else if(q.kind==='memory')rows=currentPreferences()
    else rows=tasks().filter(t=>['status','focus'].includes(p.route?.intent)||activeStatus(t.status))
    const matches=relevantRows(raw,rows)
    if(matches.length===1){
      const row=matches[0],requested=raw.match(/(?:\bv|版本\s*)(\d+)/i)
      const frozen=q.choices.find(c=>c.id===row.id)
      const revision=requested?Number(requested[1]):frozen?.revision??row.revision
      if(revision!==row.revision&&(q.kind!=='source'||!get('version',row.id+'@'+revision)))return clarifyAgain(q,turnId,'没有找到指定的版本。')
      return choose(q,row.id,raw,turnId,{id:row.id,revision,label:row.text||taskLabel(row)})
    }
    if(q.kind==='target' && address && !matches.length && ['send','edit'].includes(p.route?.intent)) {
      const choices=tasks().filter(t=>activeStatus(t.status)).map(t=>({id:t.id,revision:t.revision,label:'把 '+taskLabel(t)+' 的收件人改为 '+address}))
      choices.push({id:'new-draft',revision:0,label:'新建给 '+address+' 的草稿'})
      save('question',{...q,status:'refined',answerTurnId:turnId,originalAnswer:raw})
      return question('targetRecipient','没有找到发给 '+address+' 的现有草稿。你想改哪封，还是新建草稿？',choices,
        {route:p.route,address,turnId,sourceQuestionId:q.id,originalAnswer:raw})
    }
    return clarifyAgain(q,turnId,matches.length?'仍有多个对象符合描述。':'没有找到符合描述的对象。')
  }
  function clarificationRoute(m:any) {
    const explicit=m.answerMode==='custom', raw=m.text
    const bound=m.questionId||m.replyTo
    const pending=pendingQuestions(), q=bound?get('question',bound):pending.length===1?pending[0]:null
    if(!explicit&&!bound&&!pending.length)return
    if(!explicit&&(m.approvalId||m.cardChoices?.length))return
    const addr=answerAddress(raw),value=answerValue(raw)
    const number=spokenNumber(raw)
    const exact=pending.some(item=>item.choices.some(c=>[c.label,c.id,c.label.split(' · ')[0]].some(s=>s?.toLowerCase()===value.toLowerCase())))
    const nameOnly=/^(?:(?:给|收件人是)\s*)?(?:[A-Z][a-z]{1,18}(?: [A-Z][a-z]{1,18})?|[张王李刘陈赵林孙吴周郑徐沈小][\u4e00-\u9fff]{1,2})$/.test(value) && !/^(Hello|Hi|Thanks|Thank You)$/i.test(value)
    const needsAddress=nameOnly&&pending.some(item=>['contact','recipient'].includes(item.kind)) && (!q||['contact','recipient'].includes(q.kind))
    const contentAnswer=pending.some(item=>item.kind==='content') && isContentAnswer(raw) && (!bound||!q||q.kind==='content')
    const readAnswer=pending.some(item=>item.kind==='draftRead'&&matchDraftChoices(draftDescription(value).target,item.choices).length>0)
    const classifier=quickRoute(raw,false)
    const calendarMatches=pending.filter(item=>item.kind==='calendar'&&(!bound||item.id===bound)&&calendarAnswer(item.payload.plan,item.payload.field,raw,now()))
    const calendarResponse=(!classifier||/^(?:标题|主题|名称)/.test(raw))&&calendarMatches.length>0
    const direct=calendarResponse||readAnswer||contentAnswer||needsAddress||exact||number!==undefined||isOtherAnswer(raw)||Boolean(addr&&pending.some(item=>['contact','recipient','target'].includes(item.kind)))
    const namesObject=/那(?:一)?[封条位]|的(?:邮件|草稿|周报|邀请)|^(?:是|给|我选|收件人是)/.test(raw)
    const asking=/什么|怎么样|为什么|如何|[吗么？?][。！!\s]*$/.test(raw)
    const related=q && !classifier && !asking && ((['habit','content'].includes(q.kind)||namesObject)&&byAnswer(q,raw)||
      namesObject&&relevantRows(raw,q.choices.map(c=>({...c,subject:c.label}))).length)
    if(!explicit&&!direct&&!related)return
    if(m.cardContextMismatch || explicit&&!bound)return {intent:'staleQuestion'}
    if(!bound&&pending.length!==1) {
      // A calendar answer that matches exactly one open calendar question is an
      // explicit reference; unrelated open tasks must not turn it into a directory.
      if(calendarResponse&&calendarMatches.length===1)return {intent:'answerQuestion',questionId:calendarMatches[0].id}
      return {intent:'questionDirectory'}
    }
    return {intent:'answerQuestion',questionId:bound||q?.id}
  }
  function validModelChoice(route:any) {
    const pending=pendingQuestions()
    const q=route.questionId?pending.find(item=>item.id===route.questionId):pending.length===1?pending[0]:undefined
    if(!q)return false
    if(route.choiceId && !q.choices.some((choice:any)=>choice.id===route.choiceId))return false
    return true
  }
  function spokenTask(t:any) {return {id:t.id,revision:t.revision,status:t.status,readCount:t.readCount}}
  function explain(t:any) {
    const progress=Number.isInteger(t.readCount)?'，已读 '+t.readCount+' 份（共 '+t.totalSources+' 份）':''
    return taskLabel(t)+'：'+statuses[t.status]+progress+'。'
  }
  function openCards():CardChoice[] {
    return [
      ...pendingApprovals().filter(a=>Date.parse(a.expiresAt)>now()).map(a=>({approvalId:a.id,label:'给 '+a.recipient+' 的发送预览，'+a.subject+'，版本 '+a.revision})),
      ...pendingQuestions().map(q=>({questionId:q.id,label:'澄清问题，'+q.text+(q.payload?.route?.subject?' '+q.payload.route.subject:'')}))
    ]
  }
  function readCard(card:CardChoice|undefined,turnId:string){
    const a=card?.approvalId&&get('approval',card.approvalId)
    if(a&&a.status==='pending'&&Date.parse(a.expiresAt)>now())return say(previewText(a),{turnId,taskId:a.taskId,revision:a.revision,speechState:{approvalId:a.id}})
    const q=card?.questionId&&get('question',card.questionId)
    if(q&&q.status==='pending')return say(questionText(q),{turnId,questionId:q.id,speechState:{questionId:q.id}})
    return say('刚才的卡片已经失效。请说“有哪些待确认”查看当前事项。',{turnId})
  }
  function readDirectory(turnId:string,choices=openCards(),prefix='') {
    if(!choices.length)return say(prefix+'当前没有待确认的事项。',{turnId})
    const listing=choices.map((c,i)=>'第 '+(i+1)+' 项，'+c.label+'。').join('')
    return say(prefix+'待确认事项共 '+choices.length+' 项。'+listing+'请说“读第几项”听完整内容。',{turnId,speechState:{cardChoices:choices}})
  }
  function cardRoute(m:any){
    const raw=m.text.trim(), voice=Boolean(m.segmentIds?.length)
    if(directoryRequest(raw))return {intent:'cardDirectory'}
    const num=spokenNumber(raw)
    if(num!==undefined&&m.cardChoices?.length)return {intent:'cardRead',card:m.cardChoices[num-1]}
    const named=canonicalNames(raw).match(/^(?:请|帮我)?(?:读一下|读|重读|念|打开|查看)(?:一下)?(?:给)?\s*(.{1,100}?)\s*(?:的)(?:发送)?预览[。！!\s]*$/i)
    if(named)return {intent:'previewLookup',name:named[1].trim()}
    const card=m.approvalId?{approvalId:m.approvalId}:m.questionId?{questionId:m.questionId}:undefined
    if(rereadRequest(raw))return card?{intent:'cardRead',card}:{intent:'cardDirectory'}
    if(voice && /^(?:取消|跳过|不回答)(?:这个|这项|当前)?(?:澄清)?问题[。！!\s]*$/.test(raw))return {intent:m.questionId?'declineQuestion':'cardDirectory'}
    if(voice && !m.edited && m.approvalId && rejectSend(m.rawText))return {intent:'spokenReject'}
    if(voice && m.approvalId && rejectSend(raw))return {intent:'spokenReject'}
    if(voice&&num!==undefined&&!m.questionId&&(m.approvalId||pendingQuestions().length!==1))return {intent:'cardDirectory'}
    if(voice&&m.questionId&&num!==undefined)return {intent:'choose',questionId:m.questionId}
  }
  function handleCard(route:any,m:any){
    const turnId=m.id
    if(route.intent==='cardDirectory')return readDirectory(turnId)
    if(route.intent==='cardRead')return readCard(route.card,turnId)
    if(route.intent==='previewLookup') {
      const key=route.name.toLowerCase()
      const choices=openCards().filter(c=>c.approvalId&&c.label.toLowerCase().includes(key))
      return choices.length===1?readCard(choices[0],turnId):readDirectory(turnId,choices,choices.length?'有多个匹配的预览。':'没有找到匹配的发送预览。')
    }
    if(route.intent==='declineQuestion') {
      const q=get('question',m.questionId)
      if(!q||q.status!=='pending')return readCard(undefined,turnId)
      save('question',{...q,status:'declined',answerTurnId:turnId})
      const task=q.taskId&&get('task',q.taskId)
      if(task&&q.kind==='recipient'&&task.status==='awaiting_clarification')updateTask(task,{status:'draft',wantsSend:false})
      event('question.declined','已按口头要求关闭这个问题。',{turnId,questionId:q.id,taskId:q.taskId})
      return say('已关闭这个问题。'+(task?.needsContact?'要继续修改这封邮件，请重新指定收件人。':''),{turnId})
    }
    const a=m.approvalId&&get('approval',m.approvalId)
    if(!a)return readDirectory(turnId,openCards(),'请先听取要操作的具体卡片。')
    if(a.status!=='pending'||Date.parse(a.expiresAt)<=now())return readCard(undefined,turnId)
    if(route.intent==='spokenReject') {
      const t=get('task',a.taskId)!
      invalidate(t,'rejected')
      event('approval.closed','已按口头要求撤销发送预览。',{turnId,approvalId:a.id,taskId:t.id})
      return say('已取消给 '+a.recipient+' 的发送请求，草稿已保留。',{turnId})
    }

  }
  function apply(route:any,raw:string,turnId:string,replyReview?:any):any {
    switch(route.intent) {
      case 'readDraft':return requestDraftRead(route.query,turnId)
      case 'calendar':return calendar(route.plan,turnId)
      case 'departureTime': {
        save('message',{...userMessage(turnId)!,departurePlan:route.plan})
        return say(departureReply(route.plan),{turnId})
      }
      case 'deliveryStatus': {
        const result=deliveryReport(canonicalNames(raw),route.query,{tasks:tasks(),operations:all('operation'),mail:all('mail'),refusals:all('refusal')})
        const ids=result.deliveryQuery.taskIds
        if(result.updateFocus && ids.length)focus(ids.length===1?ids[0]:null,ids.length===1?[]:ids,turnId)
        return say(result.text,{turnId,deliveryQuery:result.deliveryQuery})
      }
      case 'authorizeSend':return handleSendInstruction(userMessage(turnId),route.instruction)
      case 'staleQuestion':return readCard(undefined,turnId)
      case 'questionDirectory':return readDirectory(turnId,openCards().filter(c=>c.questionId),'请先指出要回答哪个问题。')
      case 'answerQuestion':return answerQuestion(get('question',route.questionId),raw,turnId)
      case 'cardRead': case 'cardDirectory': case 'previewLookup': case 'declineQuestion': case 'spokenReject':
        return handleCard(route,userMessage(turnId))
      case 'new': return newTask(route,turnId)
      case 'chat':
      case 'clarify': {
        const message=textValue(route.reply,600)
        if(replyReview?.filtered)event('chat.reply.filtered','模型审查发现回复包含未经执行的完成声明，已改写回复。',{turnId,intent:route.intent,...replyReview.filtered})
        return say(message||'可以告诉我想起草什么邮件，或指定要查看的草稿。',{turnId})
      }
      case 'avoidMemory':return say('这项要求只用于本次对话。',{turnId})
      case 'remember': {
        if(!/(以后|今后|长期|记住|默认|往后)/.test(raw)) return say('这项要求要作为今后的默认值吗？',{turnId})
        const m=putPreference(raw,turnId)
        const msg=get('message',turnId)
        if(msg)save('message',{...msg,memoryId:m.id})
        return say('已记住这项约定：'+m.text,{turnId,memoryId:m.id})
      }
      case 'recall': {
        const m=memories().filter(m=>m.kind==='clarification').at(-1)
        return say(m?'上次的记录是：'+m.text:'目前没有可查的已确认选择。',{turnId,memoryId:m?.id})
      }
      case 'forget':
      case 'editMemory': {
        const rows=memories().filter(m=>route.memoryId?m.id===route.memoryId:m.kind!=='clarification')
        if(rows.length!==1) {
          if(rows.length) return question('memory','要更新哪一条记忆？',rows.map(m=>({id:m.id,label:m.text,revision:m.revision})),{turnId,action:route.intent,text:route.memoryText})
          return say('没有找到与本次要求匹配的记忆。',{turnId})
        }
        if(route.intent==='forget') forget(rows[0].id,turnId)
        else putPreference(textValue(route.memoryText)||raw,turnId,rows[0].id)
        return say('已更新这条记忆。',{turnId})
      }
      case 'choose': {
        const pending=pendingQuestions()
        const msg=userMessage(turnId)
        const explicitId=msg?.questionId||msg?.replyTo||route.questionId
        if(!explicitId&&pending.length>1)return readDirectory(turnId,openCards().filter(c=>c.questionId))
        if(msg?.segmentIds?.length&&!explicitId&&(msg?.approvalId||pending.length!==1))return readDirectory(turnId)
        if(!explicitId&&pending.length>1) return say('还有多个问题待答，请选择对应问题中的选项。',{turnId})
        const q=explicitId?get('question',explicitId):pending.at(-1)
        if(!q||q.status!=='pending')return readCard(undefined,turnId)
        const spoken=Boolean(msg?.segmentIds?.length)
        const answer=spoken&&!msg?.edited?msg!.rawText:raw
        const choice=byAnswer(q,answer,spoken?undefined:route.choiceId)
        if(!choice)return readCard({questionId:q.id,label:''},turnId)
        return choose(q,choice.id,raw,turnId)
      }
      case 'compare': {
        const rows=tasks().filter(t=>!route.targets?.length||route.targets.some(k=>match([t],k).length))
        focus(null,rows.map(t=>t.id),turnId)
        return say(rows.map(explain).join('\n')||'还没有找到对应的任务。',{turnId,speechState:{tasks:rows.map(spokenTask)}})
      }
      case 'stop':
      case 'cancel': {
        let rows=tasks().filter(t=>activeStatus(t.status)||sending(t.status))
        if(!rows.length)return say('目前没有可停止或取消的任务。',{turnId})
        const matches=route.target?match(rows,canonicalNames(textValue(route.target,150))):[]
        if(matches.length) rows=matches
        else if(!route.target&&!meta().ambiguousIds.length&&meta().focusTaskId) rows=rows.filter(t=>t.id===meta().focusTaskId)
        // A negative utterance may refer to a mistranscribed name. Suspend every
        // plausible candidate first; clarification cannot leave another card live.
        const ids=new Set(rows.map(t=>t.id))
        for(const q of pendingQuestions()) {
          const recipientQuestion=q.kind==='recipient' && ids.has(q.taskId)
          const targetQuestion=q.kind==='target' && q.payload?.route?.intent==='send' && q.choices.some(c=>ids.has(c.id))
          if(recipientQuestion||targetQuestion)save('question',{...q,status:'stopped'})
        }
        for(const t of rows) {
          if (sending(t.status)) {say('此版本已经提交，正在按原操作编号核实。',{turnId,taskId:t.id,speechState:{tasks:[spokenTask(t)]}});continue}
          const curr=invalidate(t,'stopped')
          const cancelTask=route.intent==='cancel' && rows.length===1 && (!route.target||matches.length===1)
          const status=cancelTask?'cancelled':curr.status==='awaiting_clarification'&&!curr.needsContact?'draft':curr.status
          updateTask(curr,{wantsSend:false,status})
        }
        if(rows.length>1) return askTarget(rows,{...route,target:undefined},turnId)
        if(route.steer && rows.length===1 && (!route.target||matches.length)) {
          const current=get('task',rows[0].id)
          return edit(current,route.steer,turnId)
        }
        if(rows.length===1&&sending(rows[0].status))return
        if(route.target && !matches.length)return say('对应收件人尚未定位；已暂缓可能相关的发送请求。',{turnId})
        return say(route.intent==='cancel'?'已取消这项任务。':'已停止本次发送。',{turnId})
      }
      case 'send':
      case 'edit':
      case 'status':
      case 'focus':
      case 'reference': {
        if(route.intent==='edit'&&!route.originTurnId)route={...route,originTurnId:turnId}
        const t=target(route,turnId)
        if(!t)return
        event('target.bound','已确定本次操作的目标。',{...taskFacts(t),turnId,reason:route.target?'explicit':'focus'})
        if(route.intent==='edit') {
          const revised=edit(t,route,turnId)
          if(route.scope==='risk') {
            const count=Number(meta().riskChoices||0)+1
            setMeta({riskChoices:count})
            if(count===3 && !currentPreferences().some(m=>m.category==='scope'))
              question('habit','今后的周报也默认只看风险吗？',[{id:'yes',label:'设为默认'},{id:'no',label:'仅这次'}],{turnId,memoryText:'以后项目周报默认只看风险。'})
          }
          return revised
        }
        if(route.intent==='send') return request(t,turnId)
        if(route.intent==='reference')return reference(t,route,turnId)
        return say(explain(t),{...taskFacts(t),turnId,speechState:{tasks:[spokenTask(t)]}})
      }
      default:return say('请说明想查询、修改或起草哪封邮件。',{turnId})
    }
  }
  const fallbackRoute=(text:string)=>({intent:'clarify',reply:'我还没理解这句话。可以告诉我收件人、邮件主题，或指出要修改的草稿。'})
  function bindEditSource(route:any,raw:string) {
    if(route?.intent!=='edit'||!route.recipient||route.replaceBody)return route
    const original=canonicalNames(raw).toLowerCase()
    const change=original.search(/改给|改发给|换成|收件人改为|改成给|改为/)
    if(change<0)return route
    // The address following the change names its destination, not the old draft.
    const before=original.slice(0,change)
    const sources=tasks().filter(t=>[t.id,t.recipientEmail,t.recipient,t.subject!=='邮件'&&t.subject]
      .some(value=>value&&before.includes(value.toLowerCase())))
    if(sources.length===1)return {...route,target:sources[0].id}
    if(sources.length>1)return {...route,target:undefined,editSourceIds:sources.map(t=>t.id)}
    return {...route,target:undefined}
  }
  async function resolveRoute(message:any) {
    const raw=message.text
    if(message.answerMode==='custom')return clarificationRoute(message)
    if(!message.edited && message.rawText && message.rawText!==raw) {
      const original=quickRoute(message.rawText,false)
      if(original?.intent==='stop'||original?.intent==='cancel') return original
    }
    const fast=bindEditSource(quickRoute(raw,pendingQuestions().length>0),raw)
    // Whole-body edits and explicit stop/cancel/choice commands are safety and
    // state-machine controls. They must not depend on the semantic model.
    if(fast?.replaceBody)return fast
    if(fast && ['stop','cancel','avoidMemory','choose'].includes(fast.intent)) return fast
    if(isTransferAction(raw) && message.answerMode!=='custom')return {intent:'chat',reply:'我可以帮你撰写邮件。当前可用工具无法操作账户转账。'}
    if(message.answerMode!=='custom' && !/(?:邮件|邮箱)/.test(raw) && /(?:帮我|替我|请|想让你|麻烦)?(?:向.{1,24}|给.{1,24})?(?:写|起草|拟|发送|发|代发|群发)(?:一?[个条封份]?)?(?:手机)?短信/.test(raw)) {
      const content=draftContent(raw)
      const delivery=/(?:发送|代发|群发|发(?:一?条)?短信)/.test(raw)
      const reply=delivery?'目前只能投递到模拟邮箱，无法代发手机短信。':content.facts.length?content.facts.join(''):'短信想告诉对方什么？可以说“帮我写一条短信，正文是……”并补充要点。'
      return {intent:'chat',reply}
    }
    const instruction=sendInstruction(raw)
    if(instruction && !message.questionId && (instruction.kind!=='send'||permission().enabled))return {intent:'authorizeSend',instruction}
    const card=cardRoute(message)
    if(card)return card
    const pending=pendingQuestions(), questionId=message.questionId||message.replyTo
    const specificIntent=()=>{
      const read=readDraftRequest(raw)
      if(read)return {intent:'readDraft',query:read}
      const previous=precedingMessage.get(activeSessionId,message.id)
      const inquiry=deliveryInquiry(canonicalNames(raw),!message.questionId&&!message.replyTo&&previous?JSON.parse(previous.data as string):undefined,tasks)
      if(inquiry)return {intent:'deliveryStatus',query:inquiry}
      const plan=departurePlan(raw,()=>{
        const last=previousUser.get(activeSessionId,message.id)
        return last && JSON.parse(last.data as string).departurePlan
      })
      if(plan)return {intent:'departureTime',plan}
      const lookup=raw.match(/^(?:请|帮我)?(?:看看|看下|查看|查一下|打开|找一下)\s*([^，。！？?]{1,40})(?:[。！？?])?$/)?.[1]?.trim()
      if(lookup && tasks().some(t=>t.subject.includes(lookup))) return {intent:'focus',target:lookup}
    }

    // Semantic intent recognition is itself an Agent Loop: the model may inspect
    // live task/calendar/memory state through tools, then commits one route.
    if(llm?.available) {
      try {
        const proposed=await runIntentAgent({llm, now:now(), trace, freeSlots, context:{
          text:raw, questionId, uncertainties:message.uncertainties, focusTaskId:meta().focusTaskId, ambiguousIds:meta().ambiguousIds,
          tasks:tasks().map(t=>({id:t.id,recipient:t.recipient,subject:t.subject,status:t.status,revision:t.revision})),
          history:all('history').map(t=>({id:t.id,recipient:t.recipient,subject:t.subject,createdAt:t.createdAt})),
          questions:pending.map(q=>({id:q.id,text:q.text,choices:q.choices})),
          contacts, memories:memories().map(m=>({id:m.id,kind:m.kind,text:m.text})),
          calendarEvents:all('calendarEvent').map(e=>({id:e.id,title:e.title,description:e.description,startAt:e.startAt,endAt:e.endAt})),
          historyContext:historyContext(),
        }})
        const route=validatedRoute(proposed)
        if(route?.intent==='choose') {
          if(validModelChoice(route)) return route
        } else if(route?.intent==='calendar') {
          const calendarPlan=calendarPlanFromRoute(route,raw,now())
          if(calendarPlan) return {...route,plan:calendarPlan}
          return {intent:'clarify',reply:'请补充要查询或添加的日期或时间。'}
        } else if(route?.intent==='readDraft') {
          const specific=specificIntent()
          if(specific?.intent==='readDraft') return {...route,query:specific.query}
        } else if(route?.intent==='deliveryStatus') {
          const specific=specificIntent()
          if(specific?.intent==='deliveryStatus') return {...route,query:specific.query}
        } else if(route?.intent==='departureTime') {
          const specific=specificIntent()
          if(specific?.intent==='departureTime') return {...route,plan:specific.plan}
        } else if(route?.intent==='focus') {
          if(route.target) return route
          const specific=specificIntent()
          if(specific?.intent==='focus') return {...route,target:specific.target}
          return route
        } else if(route) return route
      } catch { if(!closed) tx(()=>event('model.unavailable','语义服务暂不可用，本轮采用示例规则。',{turnId:message.id})) }
    }

    const specific=specificIntent()
    if(specific)return specific
    const clarifying=clarificationRoute(message)
    if(clarifying)return clarifying
    const calendarPlan=calendarRequest(raw,now())
    if(calendarPlan)return {intent:'calendar',plan:calendarPlan}
    const compoundEdit=decide && fast?.intent==='edit' && /[,，；;、]|同时|并且|顺便/.test(raw)
    if(!llm && fast && !compoundEdit) return fast
    if(!decide) return fast||fallbackRoute(raw)
    try {
      const proposed=await decide({kind:'route',instructions:routePrompt,input:{text:raw,questionId,uncertainties:message.uncertainties,focusTaskId:meta().focusTaskId,ambiguousIds:meta().ambiguousIds,tasks:tasks().map(t=>({id:t.id,recipient:t.recipient,subject:t.subject,status:t.status,revision:t.revision})),history:all('history').map(t=>({id:t.id,recipient:t.recipient,subject:t.subject,createdAt:t.createdAt})),questions:pending.map(q=>({id:q.id,text:q.text,choices:q.choices})),contacts,...historyContext()}})
      const route=validatedRoute(proposed)
      if(compoundEdit) {
        if(route?.intent!=='edit')return fast
        // A parser may know the new addressee while the model understands a
        // second clause. Preserve each explicit field and the original request.
        const explicit=Object.fromEntries(Object.entries(fast).filter(([,value])=>value!==undefined))
        return {...route,...explicit,...(fast.recipient?{target:fast.target}:{})}
      }
      if(route?.intent==='choose')return fallbackRoute(raw)
      if(route?.intent==='calendar') {
        const plan=calendarPlanFromRoute(route,raw,now())
        if(plan) return {...route,plan}
      }
      if(route)return route
    } catch { if(!closed) tx(()=>event('model.unavailable','语义服务暂不可用，本轮采用示例规则。',{turnId:message.id})) }
    return fast||fallbackRoute(raw)
  }
  async function reviewReply(route:any,raw:string) {
    const draft=textValue(route?.reply,600)
    if(!decide||!draft||!['chat','clarify'].includes(route?.intent))return null
    try {
      const review=await decide({kind:'replyReview',instructions:replyReviewPrompt,input:{intent:route.intent,user:raw,draft,actions:[]}})
      if(!review||review.safe!==false)return null
      const reply=textValue(review.reply,600)||'我还没有执行这个操作。需要的话，我先帮你起草或确认下一步。'
      return {
        route:{...route,reply},
        filtered:{original:draft,reply,reason:textValue(review.reason,300)||'模型判断回复包含未经执行的完成声明'}
      }
    } catch {
      return null
    }
  }
  function enqueue(messageId:string) {
    if(inFlight.has(messageId))return inFlight.get(messageId)!
    const hint=dispatchHint(userMessage(messageId)!)
    const execute=async()=>{
      if(closed)return
      const message=userMessage(messageId)
      if(!message||message.delivery==='done')return
      return trace.runTrace(`用户轮次 · ${textValue(message.text,40)}`, {
        turnId:messageId,
        text:message.text,
        mode:message.submitMode,
        connectionId:message.connectionId,
      }, async()=>{
        const route=await resolveRoute(message)
        const reviewed=await reviewReply(route,message.rawText||message.text)
        if(closed)return {intent:route.intent,closed:true}
        try {
          tx(()=>{
            const current=userMessage(messageId)!
            if(current.delivery==='done')return
            event('turn.routed','已解析用户意图。',{turnId:current.id,intent:route.intent,inboxPriority:hint.priority,...versions})
            apply(reviewed?.route??route,current.text,current.id,reviewed)
            save('message',{...userMessage(current.id),delivery:'done',intent:route.intent,processedAt:stamp()})
            event('turn.completed','本轮发言已处理。',{turnId:current.id,openQuestions:pendingQuestions().length})
            compact()
          })
        } catch(error:any) {
          if(!(error.status>=400 && error.status<500))throw error
          // The action transaction rolled back, but the user's turn received a
          // definitive answer. Only an unfinished infrastructure failure needs replay.
          tx(()=>{
            save('message',{...userMessage(messageId),delivery:'done',intent:route.intent,outcome:'rejected',processedAt:stamp()})
            say(error.message,{turnId:messageId})
            event('turn.rejected','本轮请求无法在当前状态执行。',{turnId:messageId,intent:route.intent})
          })
        }
        schedule()
        return {intent:route.intent,rejected:userMessage(messageId)?.outcome==='rejected'||undefined}
      }, {metadata:{turnId:messageId,connectionId:message.connectionId,submitMode:message.submitMode}})
    }
    const work=turnQueue.add(hint,execute)
    inFlight.set(messageId,work)
    work.then(()=>inFlight.delete(messageId),()=>inFlight.delete(messageId))
    return work
  }
  function dispatchHint(message:any):TurnHint {
    const route=quickRoute(message.rawText||message.text,pendingQuestions().length>0)
    const priority=({stop:0,cancel:0,choose:1,edit:1,reference:1,chat:2,status:2,new:3} as Record<string,number>)[route?.intent]??2
    // Resolve only explicit, stable scopes here. Ellipses, historical references
    // and pending questions are ordered against all preceding conversation turns.
    if(route?.intent==='chat')return {priority,keys:[]}
    const scoped=['new','edit','send','stop','cancel','status'].includes(route?.intent)
    const target=route?.intent==='new'?route.recipient:route?.target
    const contact=scoped && typeof target==='string' && contactFor(target)
    if(!contact || pendingQuestions().length || (route.intent!=='new' && tasks().filter(t=>t.recipient===contact.name && activeStatus(t.status)).length!==1))return {priority,keys:null}
    const keys=[contact.name]
    const replacement=route.recipient && contactFor(route.recipient)
    if(replacement && replacement.name!==contact.name)keys.push(replacement.name)
    return {priority,keys}
  }
  async function submit(input:any) {
    if(closed)throw problem('当前会话已关闭。')
    const id=textValue(input?.id,160),text=textValue(input?.text,8000)
    if(!id||!text)throw problem('发言需要唯一编号和文字。',400)
    const old=userMessage(id)
    if(old&&old.role!=='user') throw problem('发言编号已占用。')
    if(!old)tx(()=>{
      const connectionId=textValue(input.connectionId,140)
      const data:any={id,text,role:'user',sessionId:activeSessionId,createdAt:stamp(),delivery:'pending',rawText:textValue(input.rawText,8000)||text,connectionId,submitMode:textValue(input.submitMode||input.mode,40),segmentIds:Array.isArray(input.segmentIds)?input.segmentIds.slice(0,150):[],uncertainties:Array.isArray(input.uncertainties)?input.uncertainties.slice(0,50):[],questionId:textValue(input.questionId,160),replyTo:textValue(input.replyTo,160)}
      data.inputGeneration=inputGeneration
      data.edited=input.edited===true||Boolean(input.segments?.some?.((s:any)=>s.edited===true))
      data.answerMode=input.answerMode==='custom'?'custom':undefined
      data.cardContextMismatch=input.cardContextMismatch===true
      data.clientId=textValue(input.clientId,160)
      data.approvalId=textValue(input.approvalId,160)
      Object.assign(data,sendBinding(input))
      if(Array.isArray(input.cardChoices))data.cardChoices=input.cardChoices.filter(c=>c&&typeof c==='object').map(c=>({approvalId:textValue(c.approvalId,160),questionId:textValue(c.questionId,160)}))
      if(Array.isArray(input.segments))data.segments=input.segments.slice(0,150).map(s=>({id:textValue(s.id,160),sequence:s.sequence,startedAt:s.startedAt,endedAt:s.endedAt,finalAt:s.finalAt,
        ...sendBinding(s),connectionId:textValue(s.connectionId,160),approvalId:textValue(s.approvalId,160),rawText:textValue(s.rawText,16000),text:textValue(s.text,16000),captureRawText:textValue(s.captureRawText,16000),edited:s.edited===true,failed:s.failed===true,uncertainties:s.uncertainties}))
      setMeta({lastInputId:id})
      maybeAutoTitle(text)
      save('message',{...data,arrivalSequence:store.sequence()+1})
      touchSession()
      event('turn.received','已接收发言，等待解析。',{turnId:id,connectionId,segmentIds:data.segmentIds,submitMode:data.submitMode,mergeReason:textValue(input.mergeReason,180)})
    })
    if(userMessage(id)!.delivery!=='done')await enqueue(id)
    return {id,turnId:id,duplicate:!!old}
  }
  function planner(t:any) {
    if(!t.listed)return {action:'list_sources'}
    const unread=t.documents.filter(d=>!t.sources.some(s=>s.id===d.id))
    if(unread.length) return {action:'read_source',sourceId:unread[0].id}
    return {action:'save_draft'}
  }
  const delay=()=>new Promise<void>(resolve=>setTimeout(resolve,Math.max(0,delayMs)))
  function schedule() {
    if(closed||timer)return
    timer=setTimeout(()=>{
      timer=undefined
      if(closed)return
      const waiting=tasks().filter(t=>(t.status==='queued'||t.status==='working')&&!running.has(t.id))
      // Persist the actual last-step sequence, so a third runnable task receives
      // the next free slot even if another task just yielded its eighth step.
      waiting.sort((a,b)=>(a.lastServed||0)-(b.lastServed||0))
      for(const t of waiting.slice(0,Math.max(0,2-running.size))) {
        running.add(t.id)
        runStep(t).catch(()=>{
          if(closed)return
          const latest=get('task',t.id)
          if(latest?.revision!==t.revision||!['queued','working'].includes(latest.status))return
          tx(()=>{updateTask(latest,{status:'failed'});say('整理资料失败，请重新提出修改要求。',taskFacts(latest));event('step.failed','工具步骤出错。',taskFacts(latest))})
        }).finally(()=>{running.delete(t.id);schedule()})
      }
    },0)
    timer.unref?.()
  }
  function fallbackEvent(kind:string,details:any) {
    if(!closed)tx(()=>event('model.unavailable','模型'+(kind==='step'?'决策':'起草')+'暂不可用，本步使用示例规则。',details))
  }
  async function runStep(t:any) {
    return trace.runSpanInTurn(t.turnId, `任务步骤 · ${textValue(t.subject,40)}`, 'step', {
      taskId:t.id,
      revision:t.revision,
      subject:t.subject,
      turnId:t.turnId,
      status:t.status,
    }, () => runStepCore(t), {metadata:{taskId:t.id,turnId:t.turnId}})
  }
  async function runStepCore(t:any) {
    const stepId=uid('step'), started=now(), details={...taskFacts(t),stepId}
    const expected=planner(t)
    const allowed=expected.action==='read_source'?t.documents.filter(d=>!t.sources.some(s=>s.id===d.id)).map(d=>d.id):[]
    tx(()=>{updateTask(t,{status:'working'});event('step.before','已载入最新任务、记忆与可用工具。',{...details,...versions,memoryRefs:t.memoryRefs,remainingSteps:8-((t.stepCount||0)%8)})})
    let result:any=expected
    if(decide) {
      try {
        const selected=await decide({kind:'step',instructions:stepPrompt,input:{goal:t.subject,userRequest:t.requirement,revision:t.revision,observations:t.sources,listed:t.listed,allowed:[expected.action],tools:{[expected.action]:toolsSpec[expected.action]},availableSourceIds:allowed,remainingSteps:8-((t.stepCount||0)%8),preferences:taskPreferences(t.subject).map(m=>({id:m.id,text:m.text}))}})
        if(selected) result=selected
      } catch {fallbackEvent('step',details)}
    }
    if(closed)return
    let curr=get('task',t.id)!
    if(curr.revision!==t.revision||curr.status!=='working')return
    const action=result.action
    const valid=action===expected.action && (action!=='read_source'||allowed.includes(result.sourceId))
    if(!valid) {
      tx(()=>{
        const count=(curr.noProgress||0)+1
        updateTask(curr,{status:count>=2?'failed':'queued',noProgress:count})
        event('step.rejected','所选动作或参数不符合本步工具约束。',details)
        if(count>=2) say('连续两次没有取得进展，已暂停这项任务。可以修改要求后重试。',details)
      })
      return
    }
    tx(()=>{event('step.validated','已验证下一步的动作与参数。',{...details,action});event('action.before','开始执行邮件技能工具。',{...details,action})})
    await delay()
    if(closed)return
    const toolInput:any=action==='read_source'?{sourceId:result.sourceId}:action==='save_draft'?{taskId:t.id,revision:t.revision,subject:t.subject}:{taskId:t.id}
    const observed:any=await trace.runSpan(`工具 ${action}`,'tool',toolInput,async()=>{
      if(action==='list_sources')return {listed:true}
      if(action==='read_source') {
        const doc=t.documents.find(d=>d.id===result.sourceId)
        return {document:doc}
      }
      if(action==='save_draft') {
        const evidence=makeEvidence(t,t.sources)
        let body=t.verbatimBody?evidence[0]:composeLocal(t,evidence)
        if(decide && !t.verbatimBody) {
          try {
            const framing=draftFraming(t)
            const proposal=await decide({kind:'compose',instructions:composePrompt,input:{recipient:t.recipient,subject:t.subject,requirement:t.requirement,scope:t.scope,detail:t.style,additions:t.additions,sourceExcerpts:t.excerpts,evidence,sourceRefs:t.sourceRefs,framing}})
            const candidate=textValue(proposal?.body,10000)
            const required=[...evidence,...t.excerpts,...t.additions]
            if(groundedBody(candidate,required,framing,false))body=candidate
          } catch {fallbackEvent('compose',details)}
        }
        return {body}
      }
      return {}
    },{metadata:{taskId:t.id,action,stepId}})
    if(closed)return
    curr=get('task',t.id)!
    tx(()=>{
      event('action.after','工具已返回，等待核对任务版本。',{...details,action,durationMs:Math.max(0,now()-started)})
      if(curr.revision!==t.revision||curr.status!=='working') {event('observation.stale','已忽略旧版本返回的只读结果。',details);return}
      event('observation.checked','步骤与当前任务版本相符。',details)
      const stepCount=(curr.stepCount||0)+1
      const base={stepCount,lastServed:store.sequence(),noProgress:0}
      if(action==='list_sources')updateTask(curr,{...base,listed:true,status:'queued'})
      if(action==='read_source') {
        const sources=[...curr.sources,observed.document]
        updateTask(curr,{...base,sources,readCount:sources.length,progress:Math.round(80*sources.length/curr.totalSources),status:'queued'})
      }
      let messageId:string|undefined
      if(action==='save_draft') {
        const updated=updateTask(curr,{...base,status:'draft',body:observed.body,progress:100})
        const draft=freeze(updated)
        save('version',{...draft,id:curr.id+'@'+curr.revision,createdAt:stamp(),sourceRefs:updated.sourceRefs})
        const {text,...fields}=draftPresentation(draft)
        messageId=say(text,{...details,...fields,speechState:{tasks:[spokenTask(updated)]}}).id
        if(curr.wantsSend&&!userMessage(curr.turnId)?.prepareSendTaskId)request(updated,curr.turnId,undefined,true,curr.sendRequesterId)
      }
      event('observation.committed',action==='read_source'?'已读《'+observed.document.title+'》。':action==='save_draft'?'已保存本版草稿。':'已列出示例材料。',{...details,action,sourceId:observed.document?.id,messageId})
      if(stepCount%8===0)event('step.checkpoint','已保存检查点，任务重新排队。',details)
    })
    if(action==='save_draft'&&!closed)dispatchPrepared(get('task',t.id))
  }
  function assertCard(a:any,t:any,turn?:RecordData) {
    if(a?.status==='bound'){
      if(!turn||turn.id!==a.boundTurnId||turn.clientId!==a.clientId||!currentDraftBinding(t,turn))throw problem('这次发送确认与当前草稿不符，请重新核对。')
    }else if(!a||a.status!=='pending'||t?.status!=='awaiting_approval')throw problem('这个发送预览已失效，请重新申请。')
    if(guards.size||messages().some(m=>m.delivery==='pending')) throw problem('请先完成或丢弃当前发言。')
    if(!t||t.revision!==a.revision||Date.parse(a.expiresAt)<=now()||digest(freeze(t))!==a.fingerprint) throw problem('预览已过期或草稿已更新，请重新申请。')
  }
  function receipt(op:any) {
    const delivery=get('mail',op.id)
    if(delivery)return {kind:'accepted',delivery}
    const refusal=get('refusal',op.id)
    if(refusal)return {kind:'rejected',refusal}
    return {kind:'absent'}
  }
  function applyDeferred(t:any,outcome:string) {
    if(!t.deferredEdits?.length)return
    let cur=t
    if(outcome==='accepted') {
      // Preserve the dispatched task, receipt and version. Continue revisions in
      // a new draft with the same initial content and explicit provenance.
      const old=t
      cur=save('task',{...t,id:uid('task'),status:'draft',revision:1,deferredEdits:[],operationId:null,receiptId:null,wantsSend:false,createdAt:stamp(),updatedAt:stamp(),sourceRefs:[...t.sourceRefs,{id:t.id,revision:t.revision}]})
      save('version',{...freeze(cur),id:cur.id+'@1',createdAt:stamp()})
      say('原邮件已进入模拟邮箱，新要求将用于一份新草稿。',{taskId:old.id})
    }
    for (const pending of t.deferredEdits) {
      const updated=edit(get('task',cur.id),pending.route,pending.turnId)
      if(updated?.status)cur=updated
    }
    updateTask(get('task',t.id),{deferredEdits:[]})
  }
  function reconcile(operationId:string,restarting=false) {
    const op=get('operation',operationId)
    if(!op||op.status==='settled')return
    const t=get('task',op.taskId)
    if(!t||t.operationId!==op.id)return
    if(meta().lookupUnavailable) {
      tx(()=>{updateTask(t,{status:'verifying'});event('receipt.unknown','模拟邮箱暂时无法查询，等待核实。',{...taskFacts(t),operationId})})
      return
    }
    const answer=receipt(op)
    if(answer.kind==='absent'&&!restarting)return
    tx(()=>{
      const details={...taskFacts(t),operationId:op.id}
      if(answer.kind==='accepted') {
        const delivered=answer.delivery!
        const updated=updateTask(t,{status:'sent',progress:100,receiptId:delivered.receiptId})
        say('已发送到模拟邮箱，收件人 '+t.recipient+'。',{...details,speechState:{tasks:[spokenTask(updated)]}})
        event('receipt.accepted','已取得模拟邮箱的成功回执。',{...details,receiptId:delivered.receiptId})
        save('operation',{...op,status:'settled',outcome:'accepted',receiptId:delivered.receiptId})
        applyDeferred(updated,'accepted')
      } else if(answer.kind==='rejected') {
        const updated=updateTask(t,{status:'failed',error:'模拟邮箱明确拒绝本次发送。'})
        say('发送失败。'+refusalExplanation(answer.refusal?.reason)+'草稿已保留。',{...details,speechState:{tasks:[spokenTask(updated)]}})
        save('operation',{...op,status:'settled',outcome:'rejected'})
        event('receipt.rejected','已取得明确拒绝，已发箱无新增。',details)
        applyDeferred(updated,'rejected')
      } else {
        // In this local mailbox a synchronous query after process restart proves
        // the old process has no in-flight mailbox transaction.
        const updated=updateTask(t,{status:'draft',reusableOperationId:op.id,operationId:null})
        save('operation',{...op,status:'absent'})
        say('已核实上一版未发出，请重新预览并确认。',details)
        if(t.deferredEdits?.length) applyDeferred(updated,'absent')
        else request(updated,t.turnId,op.id)
        event('receipt.absent','已确认原操作未受理。',details)
      }
    })
    schedule()
  }
  const handoffs=new Set<string>()
  function handoff(operationId:string) {
    if(handoffs.has(operationId))return
    handoffs.add(operationId)
    delay().then(()=>{
      if(closed)return
      const op=get('operation',operationId)
      if(!op||op.status!=='submitting')return
      // This transaction belongs to the simulated mailbox. The execution receipt
      // is acknowledged in a separate transaction even when both use SQLite.
      const effect=op.fault
      tx(()=>{
        if(receipt(op).kind==='absent') {
          if(effect==='reject') save('refusal',{id:op.id,reason:'mock_rejected',createdAt:stamp()})
          else save('mail',{...op.frozen,id:op.id,operationId:op.id,receiptId:uid('receipt'),createdAt:stamp(),sentAt:stamp()})
        }
        event('mailbox.committed',effect==='reject'?'模拟邮箱已登记拒绝。':'模拟邮箱已登记邮件与回执。',{operationId:op.id,taskId:op.taskId,revision:op.revision})
      })
      if(closed)return
      if(effect==='lost') {
        tx(()=>{
          const current=updateTask(get('task',op.taskId),{status:'verifying'})
          save('operation',{...op,status:'verifying'})
          say('模拟邮箱暂未返回回执，正在核实。',{taskId:op.taskId,revision:op.revision,speechState:{tasks:[spokenTask(current)]}})
          event('receipt.interrupted','等待按原操作编号对账。',{operationId:op.id,taskId:op.taskId})
        })
        // Give the UI a chance to show the uncertainty. A restart queries the same ID.
        setTimeout(()=>{if(!closed)reconcile(op.id,true)},Math.max(100,delayMs*3)).unref?.()
      } else reconcile(op.id)
    }).finally(()=>handoffs.delete(operationId))
  }
  function approve(id:string,spokenTurn?:RecordData,clickApproval?:RecordData) {
    expire()
    const a=clickApproval??get('approval',id)
    if(a?.status==='consumed')return {operationId:a.operationId}
    const t=a&&get('task',a.taskId)
    tx(()=>{
      assertCard(a,t,spokenTurn)
      const frozen=freeze(t)
      save('approval',{...a!,status:'consumed',consumedAt:stamp()})
      if(spokenTurn){
        if(spokenTurn.enableOnSend)setPermission(true,spokenTurn.id)
        if(spokenTurn.usesSendPermission)event('permission.consumed','按本轮明确发件请求使用免重复确认许可。',{turnId:spokenTurn.id,taskId:t.id,revision:t.revision,operationId:a.operationId,version:permission().version})
        if(spokenTurn.intent==='sendClick')setMeta({lastInputId:spokenTurn.id})
        save('message',{...spokenTurn,speechApprovalState:'consumed'})
      }
      if(a!.status==='bound')focus(t.id)
      save('operation',{id:a!.operationId,status:'submitting',taskId:t!.id,revision:t!.revision,approvalId:a!.id,frozen,fault:meta().nextFault||null,createdAt:stamp()})
      setMeta({nextFault:null})
      updateTask(t,{status:'submitting',operationId:a!.operationId,reusableOperationId:null})
      event('operation.submitted','已消费本次授权并登记唯一操作编号。',{...taskFacts(t),operationId:a!.operationId,approvalId:id})
    })
    handoff(a!.operationId)
    return {operationId:a!.operationId}
  }
  function directSend(input:any){
    const requestId=textValue(input.requestId,150), taskId=textValue(input.taskId,160), clientId=textValue(input.clientId,160)
    if(!requestId||!clientId)throw problem('发送操作缺少页面或操作编号。',400)
    const id='send-click-'+requestId,old=userMessage(id)
    if(old){
      if(old.intent==='sendClick'&&old.taskId===taskId&&old.revision===input.draftRevision&&old.clientId===clientId&&old.speechApprovalState==='consumed')return
      throw problem('这次发送操作的目标已经变化。')
    }
    const explicit=input.type==='confirmDraft'
    if(input.sendContextId!==sendContextFor(clientId)||input.sendPermissionVersion!==permission().version||(!explicit&&!standingApplies(input))||
      input.blocked||!deliveryGate()||guards.size||messages().some(m=>m.delivery==='pending'))throw problem('当前许可或输入状态不允许直接发送，请重新核对。')
    const t=get('task',taskId)
    if(!t||!['draft','awaiting_approval'].includes(t.status)||t.revision!==input.draftRevision||!reviewedDraft(t))throw problem('该草稿尚未就绪或版本已变更，请核对后重试。')
    if(explicit&&(pendingQuestions().length||pendingApprovals().some(a=>a.taskId!==taskId)))throw problem('请先处理尚待确认的事项。')
    const a=explicit&&t.status==='draft'?frozenApproval(t,clientId,undefined,id):tx(()=>request(t,id,undefined,false,clientId))
    if(a?.action!=='send_mail')throw problem('请先处理这份草稿尚待确认的问题。')
    return approve(a.id,{id,role:'user',sessionId:activeSessionId,clientId,taskId,revision:t.revision,text:'发送给 '+t.recipient+' 的《'+t.subject+'》',delivery:'done',segmentIds:[],
      draftRevision:t.revision,draftSelected:true,createdAt:stamp(),processedAt:stamp(),intent:'sendClick',usesSendPermission:!explicit,speechApprovalId:a.id},a)
  }
  function disconnect(connectionId?:string,scope:'voice'|'page'|'last-page'='voice') {
    const allPages=!connectionId||scope==='last-page'
    if(allPages){
      sendContextId=uid('send-context')
      pageSendContexts.clear()
    }else if(scope==='page')pageSendContexts.delete(connectionId)
    else pageSendContexts.set(connectionId,uid('send-context'))
    if(connectionId)guards.delete(connectionId);else guards.clear()
    tx(()=>{
      const last=meta().lastInputId&&userMessage(meta().lastInputId)
      if(last&&(allPages||last.clientId===connectionId)){
        if(last.speechApprovalState==='ready')save('message',{...last,speechApprovalState:'interrupted'})
        else if(['ready','armed'].includes(last.prepareState))save('message',{...last,prepareState:'interrupted'})
      }
      for(const t of tasks()) {
        if(t.status==='awaiting_approval'&&(allPages||approvalsFor(t.id).some(a=>a.clientId===connectionId)))invalidate(t,'disconnected')
        if(t.wantsSend&&(allPages||(t.sendRequesterId??userMessage(t.turnId)?.clientId)===connectionId))updateTask(get('task',t.id),{wantsSend:false,sendRequesterId:undefined})
      }
      event('session.disconnected',allPages?'会话已断开，已撤销旧预览。':'此页面已断开，已撤销它的发送授权。',{connectionId,scope})
    })
  }
  async function act(input:any) {
    if(closed)throw problem('当前会话已关闭。')
    expire()
    const type=input?.type
    if(['newSession','selectSession','archiveSession','unarchiveSession','renameSession'].includes(type))return tx(()=>sessionAction(type,input))
    if(type==='confirmDraft')return directSend(input)
    if(type==='requestSend'&&input.requestId&&(permission().enabled||input.sendPermissionVersion||userMessage('send-click-'+input.requestId)))return directSend(input)
    if(type==='revokeSendPermission')return tx(()=>{
      const turn=save('message',{id:uid('turn'),role:'user',sessionId:activeSessionId,text:'撤销免重复确认',delivery:'done',intent:'revokePermission',createdAt:stamp()})
      setMeta({lastInputId:turn.id});setPermission(false,turn.id)
    })
    if(type==='confirmPreparedSend'){
      const m=userMessage(textValue(input.turnId,160)),id=textValue(input.taskId,160)
      if(!m||!id||m.prepareSendTaskId!==id||m.clientId!==textValue(input.clientId,160))throw problem('当前发言未授权发送这份草稿。')
      if(m.prepareState==='consumed')return
      if(m.prepareState!=='ready'&&m.prepareState!=='armed'||m.delivery!=='done'||!standingApplies(m)||meta().lastInputId!==m.id||now()-Date.parse(m.processedAt)>15000)throw problem('写完后发送的指令已失效。')
      if(input.blocked||guards.size||!deliveryGate()){tx(()=>save('message',{...m,prepareState:'blocked'}));throw problem('还有输入未完成，本次写完后发送已作废。')}
      const t=get('task',id)
      if(!t||t.revision!==m.prepareRevision||t.turnId!==m.id)throw problem('草稿已经变更，请重新发送。')
      if(m.prepareState==='ready')tx(()=>save('message',{...m,prepareState:'armed'}))
      dispatchPrepared(t);return
    }
    if(type==='approve')return approve(textValue(input.approvalId,160))
    if(type==='confirmSpoken') {
      const turn=get('message',textValue(input.turnId,160)), id=textValue(input.approvalId,160)
      if(!id||!turn||turn.speechApprovalId!==id||turn.clientId!==textValue(input.clientId,160))throw problem('这次发言没有确认该发送预览。')
      if(turn.speechApprovalState==='consumed')return {operationId:get('approval',id)?.operationId}
      if(turn.contextAtStage&&turn.contextAtStage!==sendContextFor(turn.clientId) || (turn.draftId||turn.enableOnSend||turn.usesSendPermission)&&turn.permissionAtStage!==permission().version || turn.usesSendPermission&&!standingApplies(turn))throw problem('绑定的连接或发送许可已变化，请重新确认。')
      if(turn.speechApprovalState!=='ready'||turn.delivery!=='done'||meta().lastInputId!==turn.id||now()-Date.parse(turn.processedAt)>15000)throw problem('这次口头确认已失效，请重新听取预览并确认。')
      if(input.blocked||guards.size||messages().some(m=>m.delivery==='pending')) {
        tx(()=>save('message',{...turn,speechApprovalState:'blocked'}))
        throw problem('还有发言待处理，本次口头确认已作废。请处理后重新确认。')
      }
      if(!['pending','bound'].includes(get('approval',id)?.status))throw problem('这个发送预览已失效，请重新申请。')
      return approve(id,turn)
    }
    if(type==='reconcile') {for(const op of all('operation').filter(o=>!handoffs.has(o.id)&&['verifying','submitting'].includes(o.status)))reconcile(op.id,true);return}
    const result=tx(()=>{
      if(type==='guard') {
        const key=textValue(input.connectionId,160)||'global'
        if(input.active && !guards.has(key)){
          const last=meta().lastInputId&&userMessage(meta().lastInputId)
          if(last&&(last.speechApprovalState==='ready'||['ready','armed'].includes(last.prepareState)))save('message',{...last,speechApprovalState:'interrupted',prepareState:'interrupted'})
        }
        if(input.active)guards.add(key);else guards.delete(key)
        event('input.guard',input.active?'发言处理中，发送暂缓。':'发言门禁已释放。',{connectionId:key})
        return
      }
      if(type==='clearConversation') {
        if(input.blocked||guards.size||messages().some((m:any)=>m.delivery==='pending'))throw problem('请先完成或丢弃当前发言，再清空会话。')
        for(const q of pendingQuestions())save('question',{...q,status:'cleared'})
        for(const t of tasks())invalidate(t,'session_cleared')
        for(const m of messages())store.remove('message',m.id)
        store.remove('summary',activeSessionId)
        setMeta({focusTaskId:null,ambiguousIds:[],watermark:0,lastInputId:null,focusSequence:0})
        event('session.cleared','已清空当前会话；当前会话的任务、邮件、历史草稿和日历保留。')
        return
      }
      if(type==='clearSimulatedFailure') {
        if(meta().nextFault==='reject') {
          setMeta({nextFault:null})
          event('mock.configured','已撤销下一次模拟发送失败设置。')
        }
        return
      }
      if(type==='simulateFailure'||type==='simulateLostReceipt') {
        setMeta({nextFault:type==='simulateFailure'?'reject':'lost'})
        event('mock.configured',type==='simulateFailure'?'下一次模拟发送将返回明确拒绝。':'下一次模拟发送将丢失回执。')
        return
      }
      if(type==='simulateLookupUnavailable') {setMeta({lookupUnavailable:input.active!==false});event('mock.configured','已更新回执查询可用性。');return}
      if(type==='reject'||type==='dismissApproval'||type==='closeApproval') {
        const a=get('approval',textValue(input.approvalId,160))
        if(!a||a.status!=='pending')throw problem('这个预览已失效。')
        const t=get('task',a.taskId)!
        invalidate(t,type==='reject'?'rejected':'closed')
        say('已关闭这次发送请求，草稿已保留。',taskFacts(t))
        event('approval.closed','已撤销这次发送预览。',{...taskFacts(t),approvalId:a.id})
        return
      }
      if(type==='choose') {
        const q=get('question',textValue(input.questionId,160))
        const choice=q?.choices.find(c=>c.id===input.choiceId)
        if(!choice)throw problem('所选答案不属于这个问题。',400)
        if(q?.status==='answered'&&q.choiceId===choice.id)return
        const turn=save('message',{id:uid('turn'),role:'user',sessionId:activeSessionId,clientId:textValue(input.clientId,160),text:choice.label,delivery:'done',intent:'choose',questionId:q!.id,createdAt:stamp()})
        choose(q,choice.id,choice.label,turn.id)
        event('turn.completed','已处理用户点选。',{turnId:turn.id,questionId:q!.id})
        compact()
        return
      }
      if(type==='focus'||type==='requestSend') {
        const t=get('task',textValue(input.taskId,160))
        if(!t)throw problem('没有找到这封草稿。',404)
        focus(t.id)
        if(type==='requestSend')return request(t,undefined,undefined,true,textValue(input.clientId,160))
        event('focus.changed','用户已切换当前草稿。',taskFacts(t));return
      }
      if(type==='forget')return forget(textValue(input.memoryId,160))
      if(type==='editMemory') {
        const m=get('memory',textValue(input.memoryId,160)),text=textValue(input.text,1000)
        if(!m?.active||!text)throw problem('请提供有效的记忆编号和内容。',400)
        if(m.kind==='clarification') {
          const current=save('memory',{...m,text,revision:m.revision+1,updatedAt:stamp()})
          save('memoryVersion',{...current,id:m.id+'@'+current.revision,memoryId:m.id})
          event('memory.updated','用户更正了这条问答记录。',{memoryId:m.id,revision:current.revision})
          return
        }
        return putPreference(text,uid('turn'),m.id)
      }
      throw problem('未知操作。',400)
    })
    schedule()
    return result
  }
  function recordVoice({type,text,at,id,segmentIds,clientId,connectionId,...data}:any) {
    if(closed)throw problem('当前会话已关闭。')
    return tx(()=>{
      if(type.startsWith('document.')){
        if(data.messageId){
          const message=get('message',data.messageId)
          const ref=message&&draftDocuments.historyMessage(message).document
          if(!ref||ref.type!=='draftVersion'||ref.taskId!==data.taskId||ref.revision!==data.revision)
            throw problem('消息与草稿版本不符。',400)
        }
        if(type!=='document.read.failed'&&!draftDocuments.version(data.taskId,data.revision))throw problem('此版本正文暂不可用。',400)
      }
      if(type==='voice.onset') {
        const latest=meta().lastInputId && userMessage(meta().lastInputId)
        if(!latest?.segmentIds?.includes(data.segmentId))inputGeneration++
        if(latest&&!latest.segmentIds?.includes(data.segmentId)&&(latest.speechApprovalState==='ready'||['ready','armed'].includes(latest.prepareState)))save('message',{...latest,speechApprovalState:'interrupted',prepareState:'interrupted'})
      }
      return event(type,text,{...data,observedAt:at,voiceEventId:id,segmentIds,clientId,connectionId})
    })
  }
  function close() {closed=true;if(timer)clearTimeout(timer)}
  // No emit during construction: HTTP wiring may still be binding its engine.
  initializeSessions()
  purgeMockHistory()
  // Earlier versions attached Atlas to every draft. Preserve the old revision
  // for audit, and require an actual source before any unverified draft can send.
  const unverified=tasks().filter(t=>!t.contentSource && activeStatus(t.status))
  if(unverified.length)tx(()=>{
    for(const t of unverified) {
      const origin=store.events().find(e=>e.type==='task.created' && e.taskId===t.id)?.turnId || t.turnId
      const content=draftContent(userMessage(origin)?.text || '')
      if(content.mode==='atlas' && !(t.additions||[]).length && !(t.excerpts||[]).length && !t.deferredEdits?.length) {
        const provable={...t,contentSource:{...content,originTurnId:origin}}
        if(!t.body || groundedBody(t.body,makeEvidence(provable,t.sources||[]),draftFraming(provable),false)){
          updateTask(t,{contentSource:provable.contentSource})
          continue
        }
      }
      if(t.body && !get('version',t.id+'@'+t.revision))save('version',{...freeze(t),id:t.id+'@'+t.revision,createdAt:stamp()})
      invalidate(t,'source-review')
      for(const q of pendingQuestions().filter(q=>q.taskId===t.id))save('question',{...q,status:'superseded'})
      const restored=updateTask(t,{...contentFields({mode:'missing',facts:[]},t.turnId),body:'',revision:t.revision+1,sourceRefs:[],excerpts:[],additions:[],requirement:'',wantsSend:false,reusableOperationId:null,deferredEdits:[],needsContact:false})
      event('content.review','旧版草稿缺少可核对的正文来源，已保留原版本并暂停发送。',taskFacts(restored))
      askContent(restored,restored.turnId)
    }
  })
  const oldCards=all('approval').filter(a=>a.status==='pending')
  if(oldCards.length)tx(()=>{for(const a of oldCards){const t=get('task',a.taskId);if(t)invalidate(t,'restart')}event('session.recovered','重启后已撤销旧预览。')})
  for(const op of all('operation').filter(o=>o.status==='submitting'||o.status==='verifying'))reconcile(op.id,true)
  for(const message of messages().filter(m=>m.delivery==='pending'))enqueue(message.id)
  schedule()
  return {snapshot,connect,sendContextFor,submit,act,disconnect,close,recordVoice,readDraftVersion:draftDocuments.read,setDeliveryGate(check:()=>boolean){deliveryGate=check},traces:trace.store}
}
