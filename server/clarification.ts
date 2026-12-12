import {canonicalNames} from './engine-skill.ts'

const other=/^(?:都不(?:是|对|选)|都不要|不是这(?:些|几[个项封])|选项里没有|(?:我选|选择|选)?其[他它](?:答案|选项)?(?=$|[，,。！!：:\s]|我要|我想|是给|给\s)|另外的答案)[，,。！!：:\s]*/
export function isOtherAnswer(raw:string){return other.test(raw.trim())}
export function answerValue(raw:string){
  return canonicalNames(raw.trim()).replace(other,'').replace(/^(?:我的答案是|我指的是|我说的是|我选的是|我想选|我要选|我选|我要|我想要|我想|我指|选择|选|是)\s*/,'').trim().replace(/[。！!]+$/,'').trim()
}
export function answerAddress(raw:string){
  const literal=answerValue(raw).replace(/^(?:(?:收件人|邮箱(?:地址)?|地址)(?:是|为|改为|换成|：|:)?|(?:发送|发|写|改)?给|改为)\s*/,'').trim()
  const value=literal.replace(/\s*(?:艾特|＠)\s*|\s+at\s+/ig,'@').replace(/\s*点\s*|\s+dot\s+/ig,'.').replace(/\s*([@.])\s*/g,'$1')
  if(value.length>254 || value.includes('..') || !/^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value))return
  return value
}
export function relevantRows(raw:string,rows:any[]){
  const answer=answerValue(raw).toLowerCase()
  if(!answer)return []
  const email=answerAddress(raw)?.toLowerCase()
  if(email)return rows.filter(r=>r.recipientEmail?.toLowerCase()===email||r.id.toLowerCase()===email)
  const named=answer.match(/(?:给|发给|寄给|致)\s*([a-z][a-z0-9._-]*)(?=\s|的|那|这|$)/i)?.[1]
  if(named)rows=rows.filter(r=>r.recipient?.toLowerCase()===named||r.recipientEmail?.toLowerCase()===named)
  const exact=rows.filter(r=>[r.id,r.subject,r.text,r.recipient,r.label].some(x=>x?.toLowerCase()===answer))
  if(exact.length)return exact
  const names=[...new Set(rows.map(r=>r.recipient?.toLowerCase()).filter(k=>k&&answer.includes(k)))]
  const topics=(answer.match(/周报|邀请|复盘|风险|进展|简短|简洁|详细|预算|约定/g)||[])
  const descriptions=rows.filter(r=>r.subject&&answer.includes(r.subject.toLowerCase()))
  if(!names.length&&!topics.length&&!descriptions.length)return []
  return rows.filter(r=>(!names.length||names.includes(r.recipient?.toLowerCase()))&&(!descriptions.length||descriptions.includes(r))&&
    topics.every(k=>[r.subject,r.text,r.label].some(v=>v?.includes(k))))
}
export function customHint(kind:string){
  if(kind==='content')return '请直接说或写想让收件人读到的内容，例如“会议改到周五下午三点”。'
  if(kind==='contact'||kind==='recipient')return '请说出或输入完整邮箱地址，例如 alice@example.test。'
  if(kind==='targetRecipient')return '请指出要更改收件人的草稿，或明确说“新建草稿”。'
  if(kind==='source')return '请补充来源邮件的收件人、主题或版本，以便查找实际保存的内容。'
  if(kind==='target')return '请补充目标草稿的收件人或主题，也可以告诉我新的收件人地址。'
  if(kind==='habit')return '请说明是仅限这次，还是要把哪项要求设为今后周报的默认偏好。'
  return '请说明要处理的记忆原文或关键词。'
}
