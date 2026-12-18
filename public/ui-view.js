const paths = {
  inbox:'M3 13 6 5h12l3 8v6H3zm0 0h5l2 3h4l2-3h5',
  memory:'M5 4h13a2 2 0 0 1 2 2v14H6a3 3 0 0 1-3-3V6a2 2 0 0 1 2-2Zm1 0v12m-3 1a2 2 0 0 1 2-2h15M10 8h6m-6 3h4',
  activity:'M2 12h5l3-7 4 14 3-7h5', mic:'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zm-4 6v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6',
  stop:'M6 6h12v12H6z', sliders:'M3 7h6m4 0h8M3 17h11m4 0h3M9 4v6m5 4v6',
  captions:'M3 5h18v14H3zm3 6h4m4 0h4m-12 4h8', 'arrow-up':'M12 19V5m-6 6 6-6 6 6',
  chat:'M20 4H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h4v3l4-3h8a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1zM7 9h10m-10 4h6',
  volume:'M3 9h4l5-4v14l-5-4H3zm13 0a4 4 0 0 1 0 6m2-9a8 8 0 0 1 0 12',
  mute:'M3 9h4l5-4v14l-5-4H3zm13 1 5 5m0-5-5 5',
  'corner-arrow':'M19 5v7a3 3 0 0 1-3 3H5m4-4-4 4 4 4',
  keyboard:'M3 6h18v13H3zm3 4h.1m3 0h.1m3 0h.1m3 0h.1m3 0h.1M7 15h10',
  layers:'m12 3 9 5-9 5-9-5zm-9 9 9 5 9-5m-18 4 9 5 9-5',
  file:'M6 3h8l4 4v14H6zm8 0v5h4m-9 5h6m-6 4h4', history:'M3 11a9 9 0 1 1 2 7M3 4v7h7m2-4v5l3 2',
  pen:'m4 20 4-1 12-12-3-3L5 16zm10-13 3 3', x:'m6 6 12 12M18 6 6 18',
  info:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 7v6m0-9v.1',
  right:'m9 5 7 7-7 7', check:'m4 12 5 5L20 6',
  shield:'m12 3 8 3v5c0 5-3 8-8 10-5-2-8-5-8-10V6zm-4 9 3 3 5-6',
  ask:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6l-5 3v-3H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm5 5a2 2 0 1 1 3 2c-1 1-1 1-1 2m0 2v.1',
  phone:'m5 9 2 3 3-1V8h4v3l3 1 2-3c-3-4-11-4-14 0z',
  mail:'M3 5h18v14H3zm0 1 9 7 9-7',
  calendar:'M3 5h18v16H3zm0 5h18M7 3v5m10-5v5'
}
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('class','ui-icon')
  svg.setAttribute('viewBox','0 0 24 24')
  svg.setAttribute('aria-hidden','true')
  const path = document.createElementNS(svg.namespaceURI,'path')
  path.setAttribute('d', paths[name] || paths.file)
  svg.append(path)
  return svg
}
export function element(tag, className, ...content) {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...content.filter(value => value != null))
  return node
}
export function button(text, className, handler, glyph) {
  const node = element('button',className,glyph && icon(glyph), text)
  node.type = 'button'
  node.addEventListener('click',handler)
  return node
}
export function dateLabel(value, clockOnly = false) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', clockOnly ? {hour:'2-digit',minute:'2-digit',hour12:false} : {month:'short',day:'numeric'}).format(date)
}
function address(item) {
  return [item.recipient,item.recipientEmail].filter(Boolean).join(' · ') || '待补充'
}
export function bodySection(item, label = '查看正文') {
  const section = element('details','',element('summary','',label),element('div','mail-body',item.body || '正文尚未生成。'))
  if (item.id) section.dataset.item = item.id
  return section
}
export function emptyView(heading, description) {
  return element('div','empty-view',element('h3','',heading),element('p','',description))
}
export function documentLink(taskId, revision, label, messageId) {
  const link=element('a','draft-link',label)
  link.href='/#/drafts/'+encodeURIComponent(taskId)+'/versions/'+revision
  if (messageId) link.dataset.messageId=messageId
  return link
}
function messageContent(message) {
  const ref=message.document, parts=message.display
  if (message.role!=='assistant' || message.presentationVersion!==1 || !['draft.ready','draft.read'].includes(message.kind) ||
      ref?.type!=='draftVersion' || typeof ref.taskId!=='string' || !ref.taskId.trim() ||
      !ref.taskId.isWellFormed() || !Number.isSafeInteger(ref.revision) || ref.revision<1 ||
      (message.taskId!=null && message.taskId!==ref.taskId) || (message.revision!=null && message.revision!==ref.revision) ||
      !Array.isArray(parts) || !parts.some(part=>part?.type==='documentLink') ||
      !parts.every(part=>part?.type==='text' ? typeof part.value==='string' :
        part?.type==='documentLink' && typeof part.label==='string' && part.label.trim())) return [message.text]
  return parts.map(part=>part.type==='text' ? part.value : documentLink(ref.taskId,ref.revision,part.label,message.id))
}
export function messageRow(message) {
  const user = message.role === 'user'
  return element('article',user ? 'message user' : 'message',
    element('div','message-head',element('b','',user ? '你' : '时伴'), dateLabel(message.createdAt,true)),
    element('div','message-text',...messageContent(message)))
}
const statuses = {
  queued:['已排队',''],working:['整理中',''],draft:['草稿就绪','good'],awaiting_approval:['待发送确认','waiting'],
  awaiting_clarification:['待澄清','waiting'],submitting:['提交中','waiting'],verifying:['待核实','waiting'],
  sent:['已发送','good'],failed:['发送失败','failed'],cancelled:['已取消','']
}
export function canConfirmDraft(task,revision=task?.revision) {
  return task?.status==='draft' && task.revision===revision && Boolean(task.recipientEmail && task.body?.trim())
}
export function draftConfirmationButton(task,act,permission) {
  const send=button('确认发送','secondary small',()=>act('confirmDraft',{
    taskId:task.id,draftRevision:task.revision,sendPermissionVersion:permission?.version ?? 0
  }),'mail')
  send.dataset.directSend=task.id
  send.title='将此版本发送到模拟邮箱'
  return send
}
export function taskRow(task, focusId, act, permission) {
  const [label, tone] = statuses[task.status] || [task.status,'']
  const focus = button(task.subject || '邮件任务','task-focus',()=>act('focus',{taskId:task.id}))
  focus.title = '将这项任务设为当前对话对象'
  const meta = element('p','meta',task.recipient || '收件人待补充',' · v',String(task.revision))
  if (task.recipientEmail) meta.append(' · ',task.recipientEmail)
  if (focusId === task.id) meta.append(element('span','focus-indicator','当前对象'))
  const row = element('article','task-item',
    element('div','task-line',focus,element('span','task-status '+tone,label)),meta)
  row.dataset.task=task.id
  if (['queued','working'].includes(task.status)) {
    const progress = element('progress','task-progress')
    progress.max = 100
    progress.value = Number(task.progress) || 0
    progress.setAttribute('aria-label','任务完成进度')
    row.append(progress,element('span','meta','已读 ',String(task.readCount || 0),' / ',String(task.totalSources || 0),' 份资料'))
  }
  if (task.sources?.length) {
    const list=element('ul','source-list')
    for (const source of task.sources) list.append(element('li','',element('strong','',source.title),
      element('span','meta',[source.source,source.date].filter(Boolean).join(' · '))))
    const section=element('details','',element('summary','','已读资料（',String(task.sources.length),'）'),list)
    section.dataset.item='sources-'+task.id
    row.append(section)
  }
  if (task.body) row.append(bodySection(task,'查看草稿正文'))
  if (canConfirmDraft(task)) row.append(draftConfirmationButton(task,act,permission))
  else if (task.status === 'draft' || task.status === 'failed') {
    row.append(button('申请发送','secondary small',()=>act('requestSend',{
      taskId:task.id,draftRevision:task.revision,sendPermissionVersion:permission?.version ?? 0
    }),'mail'))
  }
  return row
}
function dialogCard(label) {
  const node = element('dialog','pending-card')
  node.open = true
  node.setAttribute('aria-label',label)
  return node
}
function closeButton(label, handler) {
  const close = button('','icon-button',handler,'x')
  close.setAttribute('aria-label',label)
  return close
}
export function approvalCard(item, act) {
  const card = dialogCard('发送确认')
  const accept = button('确认发送邮件','primary',()=>act('approve',{approvalId:item.id}),'check')
  accept.dataset.approve = item.id
  const reason = element('p','guard-reason')
  reason.setAttribute('role','status')
  reason.dataset.reason = item.id
  const preview = bodySection(item,'查看完整正文')
  preview.open = true
  card.append(
    element('div','task-line',element('strong','',icon('shield'),'发送确认 · 模拟邮箱'),
      closeButton('关闭并作废本次发送确认',()=>act('dismissApproval',{approvalId:item.id}))),
    element('h3','',item.subject),element('p','meta','收件人：',address(item)),
    element('p','meta','草稿版本 v',String(item.revision),item.expiresAt ? ' · 有效至 '+dateLabel(item.expiresAt,true) : ''),preview,
    element('div','action-row',accept,button('拒绝','secondary',()=>act('reject',{approvalId:item.id}))),reason)
  return card
}
export function questionCard(question, hidden, dismiss, act, answer) {
  if (hidden) return button('继续回答待澄清的问题','secondary reopen-question',()=>dismiss(false),'ask')
  const card = dialogCard('待澄清的问题')
  card.append(element('div','task-line',element('strong','',icon('ask'),'需要你补充'),closeButton('暂时收起问题',()=>dismiss(true))),
    element('h3','',question.text))
  for (const choice of question.choices) {
    card.append(button(choice.label,'secondary choice',()=>act('choose',{questionId:question.id,choiceId:choice.id})))
  }
  const form=element('form','custom-answer')
  form.dataset.answerFor=question.id
  const input=element('textarea')
  input.rows=2
  input.name='answer'
  input.maxLength=8000
  input.value=answer.text
  input.addEventListener('input',()=>answer.change(input.value))
  const submit=element('button','secondary small','提交答案')
  submit.type='submit'
  submit.name='sendAnswer'
  const error=element('span','custom-answer-error')
  error.setAttribute('role','alert')
  form.append(element('label','','其他答案',input),element('div','action-row',submit,error))
  form.addEventListener('submit',event=>{event.preventDefault();void answer.submit()})
  card.append(form)
  return card
}
export function historyRow(item, open) {
  const row = button('','history-row',open)
  row.append(element('span','history-summary',element('strong','',item.subject),
    element('span','meta',item.recipient || '待补充',' · ',dateLabel(item.createdAt),' · v',String(item.revision))),icon('right'))
  return row
}
export function workspaceFileRow(file, open) {
  const row = button('','history-row',open)
  const size = file.size>=1024*1024 ? (file.size/1024/1024).toFixed(1)+' MB'
    : file.size>=1024 ? Math.ceil(file.size/1024)+' KB' : file.size+' B'
  const location = file.path===file.name ? '工作区根目录' : file.path
  row.append(element('span','history-summary',element('strong','',file.name),
    element('span','meta',location,' · ',size,' · ',dateLabel(file.modifiedAt))),icon('right'))
  return row
}
const calendarDay=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric'})
const calendarClock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
export function calendarView(events) {
  const entries=events.map(event=>({event,start:Date.parse(event.startAt),end:Date.parse(event.endAt)}))
    .filter(({start,end})=>Number.isFinite(start) && Number.isFinite(end) && end>start)
    .sort((a,b)=>a.start-b.start || a.end-b.end)
  if (!entries.length) return emptyView('还没有日程','可以说“把明天下午三点到四点的产品评审加到日历”。')
  const view=element('div','calendar-view',element('p','meta','上海时间'))
  let date='',list
  for (const {event,start,end} of entries) {
    const day=calendarDay.format(start),endDay=calendarDay.format(end)
    if (day!==date) {
      date=day
      list=element('ul','calendar-events')
      view.append(element('section','calendar-day',element('h3','',day),list))
    }
    const from=element('time','',calendarClock.format(start))
    const until=element('time','',(endDay===day ? '' : endDay+' ')+calendarClock.format(end))
    from.dateTime=event.startAt
    until.dateTime=event.endAt
    list.append(element('li','',element('strong','',event.title),element('div','meta',from,' – ',until),
      ...(event.description ? [element('div','meta',event.description)] : [])))
  }
  return view
}
export function mailEntry(item, history = false) {
  const entry = element('article','entry-card',element('h3','',item.subject),
    element('p','meta','收件人：',address(item)),element('p','meta','版本 v',String(item.revision),' · ',dateLabel(item.createdAt || item.sentAt)))
  if (!history && item.receiptId) entry.append(element('p','meta','回执 ',item.receiptId))
  const detail = bodySection(item,'查看邮件正文')
  detail.open = history
  entry.append(detail)
  return entry
}
export function memoryEntry(item, edit, forget) {
  const kinds = {clarification:'已确认的澄清',preference:'长期偏好',convention:'长期约定'}
  return element('article','entry-card',element('p','',item.text),element('p','meta',kinds[item.kind] || '已确认的记忆',
    ' · v',String(item.revision),' · ',dateLabel(item.updatedAt || item.createdAt)),
    element('div','action-row',button('更正','secondary small',edit),button('忘记','plain-button small',forget)))
}
export function traceRow(event) {
  const when = [dateLabel(event.createdAt,true),event.type,event.revision && 'v'+event.revision].filter(Boolean).join(' · ')
  const row = element('article','trace-item',element('p','',event.text || event.type),element('p','meta',when))
  const refs = ['sequence','taskId','messageId','turnId','stepId','operationId','receiptId','connectionId','segmentId','segmentIds','sourceId','sourceRefs','source','action','durationMs','questionId','memoryId','reason','mode']
    .filter(key=>event[key]!=null && event[key]!=='')
    .map(key=>[key,typeof event[key] === 'object' ? JSON.stringify(event[key]) : String(event[key])].join(' = '))
  if (refs.length) row.append(element('details','',element('summary','','查看关联记录'),element('div','mail-body',refs.join('\n'))))
  return row
}
