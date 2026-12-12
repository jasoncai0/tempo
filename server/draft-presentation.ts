import type {DatabaseSync} from 'node:sqlite'
import type {openStore,RecordData} from './engine-store.ts'
import {canonicalNames} from './engine-skill.ts'
import {spokenNumber} from './spoken-cards.ts'

type DraftFields={taskId:string;revision:number;recipient:string;recipientEmail:string;subject:string;body:string}
export function draftPresentation(draft:DraftFields,explicit=false){
  const prefix=(explicit?'朗读给 ':'给 ')+(draft.recipient||'待确认收件人')+' 的'
  const label='《'+draft.subject+'》'
  const suffix=(explicit?'草稿':'草稿已就绪')+'（v'+draft.revision+'）。'
  return {kind:explicit?'draft.read':'draft.ready',presentationVersion:1,text:prefix+label+suffix,
    document:{type:'draftVersion',taskId:draft.taskId,revision:draft.revision},
    display:[{type:'text',value:prefix},{type:'documentLink',label},{type:'text',value:suffix}],
    speech:explicit?{type:'documentBody',explicit:true}:{type:'documentBody'}}
}
export function validRevision(value:unknown){return Number.isSafeInteger(value)&&Number(value)>0}
function savedVersion(row:RecordData|undefined):row is RecordData & DraftFields {
  return Boolean(row && typeof row.taskId==='string' && validRevision(row.revision) && row.id===row.taskId+'@'+row.revision &&
    typeof row.subject==='string' && typeof row.body==='string' && row.body.trim())
}
export function openDraftDocuments(db:DatabaseSync,store:ReturnType<typeof openStore>){
  const committed=db.prepare(`SELECT 1 FROM viki_events WHERE json_extract(data,'$.stepId')=?
    AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.revision')=? AND json_extract(data,'$.turnId')=?
    AND json_extract(data,'$.type')='observation.committed' AND json_extract(data,'$.action')='save_draft'
    AND (json_extract(data,'$.messageId') IS NULL OR json_extract(data,'$.messageId')=?) LIMIT 1`)
  const latest=db.prepare(`SELECT MAX(json_extract(data,'$.revision')) AS revision FROM viki_records WHERE kind='version'
    AND json_extract(data,'$.taskId')=? AND json_type(data,'$.revision')='integer' AND json_extract(data,'$.revision') BETWEEN 1 AND 9007199254740991
    AND id=json_extract(data,'$.taskId')||'@'||json_extract(data,'$.revision') AND json_type(data,'$.subject')='text'
    AND json_type(data,'$.body')='text' AND trim(json_extract(data,'$.body'))<>''`)
  function version(taskId:string,revision:number){
    const row=store.get('version',taskId+'@'+revision)
    if(savedVersion(row)&&row.taskId===taskId&&row.revision===revision)return row
  }
  function read(taskId:string,revision:number){
    const row=version(taskId,revision)
    if(!row)return
    const {recipient,recipientEmail,subject,body}=row
    return {taskId,revision,recipient:recipient||'',recipientEmail:recipientEmail||'',subject,body,latestRevision:Number(latest.get(taskId)?.revision)||revision}
  }
  function historyMessage(m:RecordData){
    if(m.role!=='assistant'||m.presentationVersion!==undefined||m.kind!==undefined||!m.stepId||!m.turnId||!m.taskId||
      !validRevision(m.revision)||typeof m.text!=='string'||!m.text.endsWith('草稿已就绪（v'+m.revision+'）。'))return m
    const row=version(m.taskId,m.revision)
    if(!row)return m
    const fields=draftPresentation(row)
    return fields.text===m.text && committed.get(m.stepId,m.taskId,m.revision,m.turnId,m.id)?{...m,...fields}:m
  }
  // Keep only persisted versions of actual tasks; the reference-library example is not a conversation draft.
  function choices(revision?:number){
    const taskIds=new Set(store.all('task').map(t=>t.id))
    const versions=new Map<string,DraftFields>()
    for(const row of store.all('version')){
      if(!savedVersion(row)||!taskIds.has(row.taskId)||(revision!==undefined&&row.revision!==revision))continue
      if((versions.get(row.taskId)?.revision??0)<row.revision)versions.set(row.taskId,row)
    }
    return [...versions.values()].map(v=>({id:v.taskId,revision:v.revision,recipient:v.recipient,recipientEmail:v.recipientEmail,subject:v.subject,
      label:(v.recipient||'收件人待定')+' · '+v.subject}))
  }
  return {read,version,historyMessage,choices}
}

const versionPattern=/(?:\bv\s*|版本\s*|第\s*)(\d+|[零〇一二两三四五六七八九十]+)\s*(?:版)?/i
// Only a command explicitly asking to hear a draft can select a document.
export function readDraftRequest(raw:string){
  const text=canonicalNames(raw.trim())
  const command=text.match(/^(?:(?:请|麻烦|帮我|给我|再|重新)\s*)*(?:朗读|重读|读|念|播报)(?:一下|一遍|出来|一遍儿)?[\s，,：:]*(.+?)[。！？?!\s]*$/)
  if(!command||!/(?:草稿|邮件|正文)/.test(command[1])||/预览|卡片/.test(command[1]))return
  return draftDescription(command[1])
}
export function draftDescription(text:string){
  const version=versionPattern.exec(text)
  const revision=version?spokenNumber(version[1])??Number.NaN:undefined
  const target=canonicalNames(text).replace(versionPattern,' ').replace(/(?:这|那)(?:一)?封|(?:当前|刚才|最新)(?:的)?|草稿(?:的正文)?|(?:邮件)?正文|邮件|[《》“”]/g,' ')
    .replace(/(?:发给|寄给|给|的)|[，,；;。！？!?]/g,' ').trim().toLowerCase()
  return {target,revision}
}
export function matchDraftChoices<T extends {id:string;recipient?:string;recipientEmail?:string;subject?:string}>(target:string,choices:T[]){
  const terms=target.split(/\s+/).filter(Boolean)
  if(!terms.length)return []
  return choices.filter(choice=>terms.every(term=>[choice.id,choice.recipient,choice.recipientEmail,choice.subject]
    .some(value=>value?.toLowerCase()===term)||(choice.subject||'').toLowerCase().includes(term)))
}
