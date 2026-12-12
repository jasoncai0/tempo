// Only the local send operation and its correlated mailbox records can establish delivery.
import {spokenNumber} from './spoken-cards.ts'
import type {RecordData} from './engine-store.ts'

type Row=RecordData
type Topic='failure'|'status'
type Inquiry={topic:Topic;priorIds?:string[];choice?:number}
type Mailbox={tasks:Row[];operations:Row[];mail:Row[];refusals:Row[]}
const compact=(s:string)=>s.toLowerCase().replace(/\s+/g,'')
const failure=/失败|退信|拒收|被退回|拒绝|没发(?:出|送)|发不出去|未送达|错误(?:代)?码|退信码|smtp/i
const transport=/发件|退信|回执|拒收|投递|发出|发送|寄出|寄送|发成|送达|发不出|发(?:了|没|过)|寄(?:了|没|过)|smtp/i
const asks=/[?？]|(?:吗|没|没有)[。！! ]*$|是否|是不是|有没有|有无|为什[么麼]|为何|怎么|原因|结果|状态|情况|几(?:封|次)|哪(?:些|封)|查(?:下|看|询|一下)|核(?:实|对)|看(?:看|一下|下)|告诉我|退信码|错误(?:代)?码/
const followup=/^(?:(?:那|所以|请问|到底|具体|刚才|上次|这次|之前|再)[，,\s]*){0,3}(?:是什么原因|原因(?:是什么)?|什么原因|为什么|怎么回事|怎么了|谁拒绝的|有(?:错误)?代码吗|有错误码吗|代码是多少|有退信吗|核实一下|查一下|再查一次)[呢吗啊？?!！。\s]*$/
const writingOrAction=/(?:起草|撰写|写一封|写封|写邮件|拟一封|帮我写|正文[：:]|主题[：:]|加一句|改给|改成|改写|重发一(?:次|封)|再发一次|不要发|别再?发)/
const general=/一般|常见|通常|举例|科普|解释一下什么是|什么是(?:退信|SMTP)|假(?:设|如)|如果.*(?:会|可能)|(?:SMTP\s*\d+|退信码).{0,5}是什么意思/i

export function deliveryInquiry(raw:string, previous:Row|undefined, getTasks:()=>Row[]):Inquiry|undefined {
  if(writingOrAction.test(raw)||general.test(raw))return
  const prior=previous?.deliveryQuery
  const linked=prior || previous?.operationId && previous?.taskId
  const receiptQuestion=/(?:对方|收件人|邮件).{0,8}(?:收到|收到了|已读)|(?:收到|已读).{0,8}(?:那封|这封|邮件)/.test(raw)
  const referencesSend=transport.test(raw) || receiptQuestion || /[发寄].{0,8}(?:成功|失败|了吗|了没)/.test(raw) ||
    /邮件|邮箱|服务器/.test(raw) && failure.test(raw)
  const deliveryAsk=referencesSend && (asks.test(raw) || /发送失败|发件记录|发送记录|寄送记录|退信记录|投递记录/.test(raw))
  const contextual=linked && raw.length<=80 && (followup.test(raw) || failure.test(raw) && asks.test(raw))
  const choice=prior?.ambiguous?spokenNumber(raw):undefined
  const selecting=choice!==undefined || prior?.ambiguous && raw.length<100 && targetRows(raw,getTasks().filter(t=>prior.taskIds.includes(t.id))).explicit
  if(!deliveryAsk && !contextual && !selecting)return
  const topic=failure.test(raw)?'failure':(!deliveryAsk && prior?.topic)||'status'
  return {topic,choice,priorIds:prior?.taskIds || (previous?.operationId && previous?.taskId?[previous.taskId]:undefined)}
}

// Cover unexpected model phrasings too. A free-form chat response is never evidence of a rejection.
export function claimsDeliveryFailure(reply:string) {
  return /(?:邮箱|收件|邮件|服务器|smtp|发件|投递|发送|寄送|对方).{0,15}(?:拒绝|拒收|退信|失败|被退回|已满|不存在)|(?:退信|错误(?:代)?码|SMTP)\s*(?:是|为|[:：])?\s*[45]\d\d|(?:收到|出现|产生).{0,5}退信|(?:mail|message|delivery|server).{0,18}(?:bounced|rejected|failed)/i.test(reply)
}

const label=(task:Row)=>[task.recipient,task.subject].filter(Boolean).join(' · ')
const addressPattern=/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/ig
function targetRows(raw:string,tasks:Row[]) {
  const key=compact(raw)
  const named=raw.match(/(?:发给|寄给|给|收件人(?:是|为)?)\s*([a-z][\w.+'@-]*|[一-龥]{1,15}?(?=的(?:那封|这封|邮件|信|发件)|那封|这封))/i)?.[1]
  const quoted=raw.match(/[《“「]([^》”」]+)[》”」]/)?.[1]
  const addresses=raw.match(addressPattern)?.map(compact)
  let rows=tasks
  let explicit=false
  const mentioned=rows.filter(t=>t.recipient && key.includes(compact(t.recipient)))
  if(!addresses && new Set(mentioned.map(t=>t.recipient)).size>1) {
    explicit=true
    rows=mentioned
  } else if(addresses||named) {
    explicit=true
    rows=rows.filter(t=>addresses ? addresses.includes(compact(t.recipientEmail||'')) :
      t.recipient && compact(t.recipient)===compact(named!))
  } else {
    if(mentioned.length){explicit=true;rows=mentioned}
  }
  if(quoted) return {explicit:true,rows:rows.filter(t=>compact(t.subject||'')===compact(quoted))}
  const subjects=rows.filter(t=>t.subject && !/^(?:邮件|通知)$/.test(t.subject) && key.includes(compact(t.subject)))
  if(subjects.length)return {explicit:true,rows:subjects}
  return {explicit,rows}
}

export function refusalExplanation(reason?:string) {
  return reason==='mock_rejected'
    ? '演示预设了本次发送失败，模拟邮箱按设置拒绝了这次提交（内部记录 mock_rejected）。没有外部 SMTP 错误码或退信原文。'
    : '模拟邮箱记录了本次拒绝，没有提供具体原因或错误码。'
}

export function deliveryReport(raw:string,query:Inquiry,box:Mailbox) {
  const {tasks,mail,refusals}=box
  // A resumed handoff may reuse an older row. For equal submission times, the
  // store's insertion order is stable. Operation IDs are random.
  const operations=box.operations.toSorted((left,right)=>String(left.createdAt).localeCompare(String(right.createdAt)))
  const refusalsById=new Map(refusals.map(refusal=>[refusal.id,refusal]))
  const accepted=(op:Row)=>op.status==='settled' && op.outcome==='accepted' && mail.some(m=>m.operationId===op.id && m.receiptId===op.receiptId && m.receiptId)
  const rejected=(op:Row)=>op.status==='settled' && op.outcome==='rejected' && refusalsById.has(op.id)
  const target=targetRows(raw,tasks)
  let rows=target.rows
  const account=!target.explicit && /(?:有(?:没有|无)?|是否有).{0,8}(?:退信|拒收|发送失败|投递失败)|所有|全部|总共|一共|发件箱|已发箱|发件记录|发送记录/.test(raw)
  const recent=/最后|最近|刚刚|刚才|上次/.test(raw)
  const latest=!target.explicit && recent
  if(rows.length>1 && recent && query.topic==='failure' && !account) {
    const mostRecentRefusal=operations.filter(op=>rows.some(t=>t.id===op.taskId)).findLast(rejected)
    if(mostRecentRefusal)rows=rows.filter(t=>t.id===mostRecentRefusal.taskId)
  }
  if(!target.explicit && !account) {
    const prior=rows.filter(t=>query.priorIds?.includes(t.id))
    if(prior.length)rows=prior
    else if(latest && operations.length)rows=rows.filter(t=>t.id===operations.at(-1)!.taskId)
  }
  // With no closer referent, a question about a failure can identify a single task
  // through its refusal record, even after a later retry or unrelated draft activity.
  if(query.topic==='failure' && !account && rows.length>1 && !target.explicit && !query.priorIds?.length) {
    const refusedTasks=rows.filter(t=>operations.some(op=>op.taskId===t.id && rejected(op)))
    if(refusedTasks.length===1)rows=refusedTasks
  }
  function reply(text:string,ambiguous=false) {
    return {text,updateFocus:target.explicit||query.choice!==undefined||ambiguous,deliveryQuery:{topic:query.topic,taskIds:rows.map(r=>r.id),ambiguous}}
  }
  if(query.choice!==undefined) {
    const id=query.priorIds?.[query.choice-1]
    if(!id)return reply('这个编号不在刚才的邮件清单里，请再说一次编号。',true)
    rows=rows.filter(t=>t.id===id)
  }
  if(target.explicit && !rows.length)return reply('没有找到匹配该收件人或主题的邮件任务。')
  if(rows.length>1 && !account && !/分别|全部|都|各自/.test(raw))
    return reply('你想查询哪一封邮件？'+rows.map((t,i)=>'第'+(i+1)+'封，'+label(t)).join('；')+'。',true)
  if(!rows.length)return reply('模拟邮箱没有发送操作，也没有拒绝记录。')
  const describe=(task:Row)=>{
    const attempts=operations.filter(op=>op.taskId===task.id)
    const last=attempts.at(-1)
    // A mailbox commit may precede acknowledgement. Only a reconciled operation has a final outcome.
    const failed=attempts.filter(rejected)
    let note=''
    if(failed.length && (query.topic==='failure'||last?.id===failed.at(-1)!.id)) {
      note=refusalExplanation(refusalsById.get(failed.at(-1)!.id)?.reason)
      if(last?.id!==failed.at(-1)!.id)note+='随后又有一次提交。'
    } else if(query.topic==='failure')note='没有查到这封邮件的发送拒绝记录。'
    if(!last)note+=task.status==='awaiting_approval'?'草稿正等待确认，尚未提交发送。':'尚未提交发送。'
    else if(accepted(last))note+='最近一次发送已取得模拟邮箱的成功回执，模拟邮箱已受理。'
    else if(last.status==='absent')note+='最近一次提交经核实未受理。'
    else if(!failed.some(op=>op.id===last.id))note+='最近一次提交的回执仍在核实。'
    if(/收到|收到了|已读|实际送达/.test(raw))note+='这里只能核对模拟邮箱回执，无法确认收件人实际收到或阅读。'
    return label(task)+'：'+note
  }
  if(account && rows.length>1) {
    const count=operations.filter(rejected).length
    const summary='模拟邮箱共记录 '+operations.filter(accepted).length+' 次成功受理，'+(count?count+' 次拒绝。':'没有已确认的拒绝记录。')
    const relevant=rows.filter(t=>operations.some(op=>op.taskId===t.id && (rejected(op)||op.status!=='settled')))
    return reply([summary,...relevant.map(describe)].join('\n'))
  }
  return reply(rows.map(describe).join('\n'))
}
