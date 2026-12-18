import { bindFnHotkey } from './fn-hotkey.js'
import { bindDraftView } from './draft-view.js'
import { createVoice } from './voice.js'
import { approvalAvailability, createReplyCursor, createSpeechPlayer, createVoiceSubmitter, isDraftSpeech, playDraftSpeech } from './ui-state.js'
import {
  element, icon, button, canConfirmDraft, emptyView, messageRow, taskRow, approvalCard, questionCard,
  historyRow, workspaceFileRow, mailEntry, memoryEntry, calendarView, traceRow, dateLabel
} from './ui-view.js'

const $ = id => document.getElementById(id)
const input = $('message-input')
const dialog = $('tool-dialog')
const empty = {sequence:-1,sessionId:'',sessions:[],sessionBusy:false,tasks:[],messages:[],approvals:[],questions:[],sent:[],history:[],memories:[],trace:[],traceVersion:'',calendarEvents:[]}
let state = empty
let online = false
let connected = false
let connecting = false
let voiceGuard = false
let typedSending = false
let typedRetry = null
let retryInComposer = false
let recoveredTyped = false
let voiceOwnsComposer = false
let typedBinding
let voiceDraft = {}
let voiceSending = false
let captureStatus = '正在听写…'
let enabledSpeech = true
let guardQueue = Promise.resolve()
let guardVersion = 0
let desiredGuard = null
let guardReady = false
let voiceMode = 'auto'
let panel = null
let tempo = {tasks:[],documents:[],reminders:[],notifications:[],providers:[],serverTime:null}
let historyFiles = {loaded:false,root:'',items:[],truncated:false}
let historyFile = null
let historyError = ''
let historyRefreshTimer
let historyEngineSource = ''
let historyTempoSource = ''
let tempoSearch = null
let tempoEditing = null
const shownTempoNotifications = new Set()
let traceList = {loaded:false,loading:false,items:[],revision:'',error:'',selectedId:null,detail:null}
let traceSelectedSpan = null
let traceExpanded = new Set()
let traceRefreshTimer
let traceFetchSeq = 0
let sessionTab = 'active'
let sessionQuery = ''
let editingMemory = null
let confirmingForget = null
const questionDrafts = new Map()
let heardCard = null
let selectedDocument=null
let spokenDocument=null
let speechUnlocked = false
let inputEpoch = 0
let voiceRole = stored('voiceRole') || 'coral'
let expiryTimer
let leaving = false
let voice
let fnMode='browser',fnHeld=false,hotkeySession=null,captureLease=null
const finalizingHolds=new Set()
const activeActions = new Set()
const sendRequestIds = new Map()
const hiddenQuestions = new Set()
const rendered = new Map()
const replies = createReplyCursor()

function stored(key) {
  try { return sessionStorage.getItem('viki.ui.'+key) } catch { return null }
}
function remember(key, value) {
  try { sessionStorage.setItem('viki.ui.'+key,value) } catch {}
}
// Duplicated tabs inherit sessionStorage. Each live page needs its own guard identity.
const clientId = crypto.randomUUID()
let guardSequence = Date.now()*1000
input.value = stored('composerText') || ''
if (input.value.trim()) {
  try { typedBinding=JSON.parse(stored('composerBinding') || '{}') } catch { typedBinding={} }
}
try {
  const saved=JSON.parse(stored('composerOutgoing') || 'null')
  if (saved?.payload?.id && saved.payload.mode==='typed' && typeof saved.raw==='string') {
    typedRetry={...saved,epoch:-1}
    recoveredTyped=true
    if (!input.value || (saved.visible && input.value===saved.raw)) {
      input.value=saved.raw
      typedBinding=saved.binding
      retryInComposer=true
    }
  }
} catch {}
voiceMode = stored('mode') === 'manual' ? 'manual' : 'auto'
enabledSpeech = stored('speech') !== 'off'

for (const target of document.querySelectorAll('[data-icon]')) target.replaceChildren(icon(target.dataset.icon))
function notice(message) {
  if (!message) return
  $('notice-text').textContent = String(message)
  $('notice').hidden = false
  if (dialog.open) {
    let local = $('dialog-notice')
    if (!local) {
      local = element('p','notice')
      local.id = 'dialog-notice'
      local.setAttribute('role','alert')
      $('dialog-content').prepend(local)
    }
    local.textContent = String(message)
  }
}
$('dismiss-notice').onclick=()=>{ $('notice').hidden=true }
async function request(path, body, signal) {
  const options = body === undefined ? {} : {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,clientId})
  }
  let response
  const timeout=AbortSignal.timeout(100000)
  try { response = await fetch(path,{...options,signal:signal ? AbortSignal.any([signal,timeout]) : timeout}) }
  catch { throw Error('暂时无法连接本地服务，请检查工作台是否正在运行。') }
  const data = await response.json().catch(()=>({}))
  if (!response.ok) throw Object.assign(Error(data.error || '操作尚未完成，请重试。'),{status:response.status})
  return data
}
function localDraft() {
  return voiceGuard || Boolean(input.value.trim()) || typedSending || Boolean(typedRetry) ||
    [...questionDrafts.values()].some(draft=>draft.sending || Boolean(draft.text.trim()))
}
function renderGuard() {
  const busy=typedSending || voiceSending || voiceDraft.submitting
  const retryVoiceHere=voiceDraft.retrying && voiceOwnsComposer && !voiceDraft.hasComposerDraft
  const separateRetry=Boolean((typedRetry && !retryInComposer) || (voiceDraft.retrying && !retryVoiceHere))
  const retry=$('retry-previous')
  retry.hidden=!separateRetry
  retry.disabled=!online || Boolean(busy)
  input.readOnly=Boolean(retryVoiceHere)
  const send=$('send-text')
  send.disabled=Boolean(!online || busy || separateRetry || voiceDraft.waitingFinal || voiceDraft.failed || !input.value.trim())
  const label=retryVoiceHere || retryInComposer ? '重试提交' : voiceOwnsComposer ? '提交发言' : '提交文字发言'
  send.title=label
  send.setAttribute('aria-label',label)
  const discard=$('discard-input')
  discard.hidden=!input.value && !voiceDraft.hasComposerDraft
  discard.disabled=Boolean(retryVoiceHere)
  discard.textContent=voiceDraft.failed ? '移除未识别的内容' : '清空'
  for(const direct of document.querySelectorAll('[data-direct-send]')) {
    direct.disabled=!online || !guardReady || localDraft() || state.guarded || activeActions.has('confirmDraft:'+direct.dataset.directSend)
  }
  for (const form of document.querySelectorAll('form[data-answer-for]')) {
    const draft=questionDrafts.get(form.dataset.answerFor)
    if (!draft) continue
    form.elements.answer.readOnly=draft.sending
    form.elements.sendAnswer.disabled=!online || draft.sending || !draft.text.trim()
    const error=form.querySelector('.custom-answer-error')
    if (error.textContent!==draft.error) error.textContent=draft.error
  }
  for (const btn of document.querySelectorAll('[data-approve]')) {
    const id = btn.dataset.approve
    const reason = approvalAvailability(state,id,localDraft(),online && guardReady)
    btn.disabled = Boolean(reason) || activeActions.has('approve:'+id)
    const hint = [...document.querySelectorAll('[data-reason]')].find(node=>node.dataset.reason===id)
    if (hint) { hint.textContent=reason; hint.hidden=!reason }
  }
}
function control(job) {
  const result = guardQueue.then(job)
  guardQueue = result.catch(()=>{})
  return result
}
function syncGuard(force = false) {
  if (leaving) return guardQueue
  const active = localDraft()
  if (active === desiredGuard && !force) { renderGuard(); return guardQueue }
  desiredGuard = active
  guardReady = false
  const version = ++guardVersion
  const sequence = ++guardSequence
  renderGuard()
  return control(async()=>{
    try {
      const result = await request('/api/guard',{active,sequence})
      if (version === guardVersion) guardReady=true
      if (result.state) applyState(result.state)
    } catch (err) {
      if (version === guardVersion) {
        guardReady=false
        if (online) setTimeout(()=>{if(version===guardVersion && !guardReady) void syncGuard(true)},1500)
      }
    } finally { renderGuard() }
  })
}
const player=createSpeechPlayer({
  play:async (message,job)=>{
    const details={turnId:message.turnId || message.id,voice:voiceRole}
    if (isDraftSpeech(message)) {
      // A document read never carries a previously heard send confirmation.
      if (heardCard?.approvalId || heardCard?.cardChoices) setHeardCard(null)
      return playDraftSpeech(message,job,{
        load:async ({taskId,revision},signal)=>(await request('/api/drafts/'+encodeURIComponent(taskId)+'/versions/'+revision,undefined,signal)).document,
        speak:(text,onPlaybackStart)=>voice.speak(text,{...details,onPlaybackStart}),
        trace:event=>{
          if (event.type==='document.read.started') spokenDocument=message.document
          void request('/api/trace',event).catch(()=>{})
        },
        enable:()=>voice.enablePlayback(),
        latestRevision:taskId=>state.messages.reduce((latest,m)=>m.kind==='draft.ready' && m.document?.taskId===taskId ? Math.max(latest,m.document.revision) : latest,0)
      })
    }
    const facts=message.speechState || {}
    const binding=facts.cardChoices ? {cardChoices:facts.cardChoices} : facts.approvalId ? {approvalId:facts.approvalId} :
      (facts.questionId || message.questionId) ? {questionId:facts.questionId || message.questionId} : null
    const complete=await voice.speak(message.text,{...details,
      onPlaybackStart:()=>{if(binding)setHeardCard(null)}})
    if(complete && !job.signal.aborted && (connected || speechUnlocked) && binding && currentCard(binding))setHeardCard(binding)
  },
  stop:segmentId=>voice.stopSpeaking(segmentId),
  onPlaying:playing=>{
    $('stop-speaking').hidden=!playing
    const panelStop=$('stop-document-speaking')
    if (panelStop) panelStop.hidden=!playing
  },
  onError:error=>notice(error.message)
})
function currentCard(binding) {
  if(binding.approvalId)return state.approvals.some(a=>a.id===binding.approvalId && Date.parse(a.expiresAt)>Date.now())
  if(binding.questionId)return state.questions.some(q=>q.id===binding.questionId)
  return binding.cardChoices?.length && binding.cardChoices.every(currentCard)
}
function sameDocument(left,right) {
  return Boolean(left?.taskId && left.taskId===right?.taskId && left.revision===right.revision)
}
function chooseDocument(ref) {
  if (ref && spokenDocument && !sameDocument(spokenDocument,ref) && !$('stop-speaking').hidden) stopSpeech()
  selectedDocument=ref
  spokenDocument=null
}
function updateSelection(previous) {
  const last=previous.messages.at(-1)
  const start=last ? state.messages.findIndex(m=>m.id===last.id)+1 : state.messages.length
  for (const message of state.messages.slice(start)) {
    if (message.role!=='assistant' || !message.taskId) continue
    const origin=state.messages.find(m=>m.id===message.turnId && m.role==='user')
    if (!origin || origin.clientId!==clientId) continue
    if (message.speechState?.approvalId || origin.intent==='focus') {
      const ref={taskId:message.taskId,revision:message.revision,approvalId:message.speechState?.approvalId}
      if (draftView.isOpen && !sameDocument(selectedDocument,ref)) draftView.close()
      chooseDocument(ref)
    } else if (!draftView.isOpen && message.kind==='draft.ready') chooseDocument(null)
    else if (!draftView.isOpen && message.kind==='draft.read') chooseDocument(message.document)
  }
  for (const old of previous.approvals) {
    if (!state.approvals.some(a=>a.id===old.id) && !selectedDocument && state.tasks.some(t=>t.id===old.taskId && canConfirmDraft(t,old.revision))) {
      selectedDocument={taskId:old.taskId,revision:old.revision,approvalId:old.id}
    }
  }
}
function sendTarget(fromVoice) {
  const target={sendPermissionVersion:state.sendPermission?.version ?? 0,sendContextId:state.sendContextId}
  if (state.approvals.length) {
    const id=fromVoice ? heardCard?.approvalId : selectedDocument?.approvalId || (state.approvals.length===1 ? state.approvals[0].id : null)
    const approval=state.approvals.find(item=>item.id===id)
    if (approval && (!selectedDocument || (approval.taskId===selectedDocument.taskId && approval.revision===selectedDocument.revision)) &&
        currentCard({approvalId:id}) && [...$('pending-list').querySelectorAll('[data-approve]')].some(node=>node.dataset.approve===id)) target.approvalId=id
    return target
  }
  if (state.questions.length || selectedDocument?.approvalId ||
      (fromVoice && selectedDocument && spokenDocument && !sameDocument(selectedDocument,spokenDocument))) return target
  const selected=selectedDocument || (fromVoice && spokenDocument)
  const ready=state.tasks.filter(task=>canConfirmDraft(task))
  const candidate=selectedDocument ? ready.find(t=>t.id===selectedDocument.taskId) : ready.length===1 ? ready[0] : null
  if (candidate && (!selected || (candidate.id===selected.taskId && candidate.revision===selected.revision)) &&
      [...$('task-list').children].some(node=>node.dataset.task===candidate.id)) {
    target.draftId=candidate.id
    target.draftRevision=candidate.revision
    if (selectedDocument) target.draftSelected=true
  }
  return target
}
function setHeardCard(binding) {
  heardCard=binding
  voice?.boundary(binding)
}
function stopSpeech() { player.stop() }
function readDraftAloud(doc) {
  const {taskId,revision,messageId}=doc
  player.playNow(state,{id:messageId,kind:'draft.read',document:{type:'draftVersion',taskId,revision},
    speech:{type:'documentBody',explicit:true}},doc)
}
async function unlockSpeech() {
  if(speechUnlocked)return
  try { speechUnlocked=await voice.enablePlayback()!==false } catch(error) { notice(error.message) }
}
function setOnline(value) {
  online=value
  $('service-status').classList.toggle('online',value)
  $('service-status').lastElementChild.textContent=value ? '工作台在线' : '正在重连服务'
  renderFn()
  renderGuard()
  renderSessions()
}
function changed(key,value) {
  const token=JSON.stringify(value)
  if (rendered.get(key)===token) return false
  rendered.set(key,token)
  return true
}
function keepDetails(root, nodes) {
  const opened = new Set([...root.querySelectorAll('details[open][data-item]')].map(node=>node.dataset.item))
  root.replaceChildren(...nodes)
  for (const node of root.querySelectorAll('details[data-item]')) if (opened.has(node.dataset.item)) node.open=true
}
function renderChat(previous) {
  if (!changed('messages',state.messages)) return
  const feed=$('chat-feed')
  const atEnd = feed.scrollHeight-feed.clientHeight-feed.scrollTop < 40
  const appendOnly = previous.length<=state.messages.length && previous.every((m,i)=>JSON.stringify(m)===JSON.stringify(state.messages[i]))
  if (!appendOnly) feed.replaceChildren()
  const additions=appendOnly ? state.messages.slice(previous.length) : state.messages
  for (const message of additions) feed.append(messageRow(message))
  $('chat-empty').hidden=state.messages.length>0
  if (atEnd || additions.at(-1)?.role==='user') feed.scrollTop=feed.scrollHeight
}
function renderQuestion(question) {
  const id=question.id
  let draft=questionDrafts.get(id)
  if (!draft) {
    draft={text:'',retry:null,sending:false,error:''}
    questionDrafts.set(id,draft)
  }
  const signature=JSON.stringify([question,hiddenQuestions.has(id)])
  if (draft.signature===signature) return draft.node
  draft.signature=signature
  draft.node=questionCard(question,hiddenQuestions.has(id),hide=>{
    if (hide) hiddenQuestions.add(id)
    else hiddenQuestions.delete(id)
    renderPending()
  },act,{
    text:draft.text,
    change(text) {
      inputEpoch++
      draft.text=text
      if (draft.retry?.text!==text.trim()) draft.retry=null
      draft.error=''
      void syncGuard()
    },
    async submit() {
      const text=draft.text.trim()
      if (!online || !text || draft.sending) return
      void unlockSpeech()
      draft.retry??={id:crypto.randomUUID(),text,mode:'typed',questionId:id,answerMode:'custom'}
      draft.sending=true
      draft.error=''
      void syncGuard()
      try {
        const result=await request('/api/message',draft.retry)
        applyState(result.state)
        if (state.questions.some(q=>q.id===id)) {
          const reply=result.state.messages.findLast(m=>m.role==='assistant' && m.turnId===draft.retry.id)
          draft.error=reply?.text || '这个问题还需要补充，请修改答案后提交。'
        } else {
          draft.text=''
          draft.retry=null
        }
      } catch (error) { draft.error=error.message }
      finally {
        draft.sending=false
        if (!state.questions.some(q=>q.id===id)) questionDrafts.delete(id)
        void syncGuard()
      }
    }
  })
  return draft.node
}
function renderPending() {
  const root=$('pending-list')
  if (changed('pending',[state.approvals,state.questions,[...hiddenQuestions]])) {
    const hadDraft=localDraft()
    const ids=new Set(state.questions.map(q=>q.id))
    for (const [id,draft] of questionDrafts) {
      if (!ids.has(id) && !draft.sending) questionDrafts.delete(id)
    }
    const rows=[...state.approvals.map(a=>approvalCard(a,act)),...state.questions.map(renderQuestion)]
    // Leave active editors mounted when another question or preview changes.
    for (const child of [...root.children]) if (!rows.includes(child)) child.remove()
    rows.forEach((row,index)=>{
      if (row!==root.children[index]) root.insertBefore(row,root.children[index] || null)
    })
    if (hadDraft!==localDraft()) void syncGuard()
  }
  renderGuard()
}
function currentSession() {
  return state.sessions.find(session=>session.id===state.sessionId)
}
function renderChatTitle() {
  const title=currentSession()?.title || '对话'
  const heading=$('chat-title')
  if (heading.textContent!==title) heading.textContent=title
  heading.title=title
}
function sessionRow(session) {
  const archived=Boolean(session.archivedAt)
  const active=session.id===state.sessionId
  const locked=!online || state.sessionBusy
  const title=session.title || '未命名会话'
  const open=button('','session-open',()=>{
    if (locked) return
    if (archived) void openArchivedSession(session)
    else if (!active) void selectSession(session.id)
  })
  const meta=[`${session.messageCount || 0} 条`,dateLabel(session.updatedAt),archived?'已归档':''].filter(Boolean).join(' · ')
  open.append(...[
    element('span','session-name',title),
    session.preview ? element('span','session-preview',session.preview) : null,
    element('span','session-meta',meta)
  ].filter(Boolean))
  open.disabled=locked || (active && !archived)
  open.setAttribute('aria-label',archived ? '恢复并打开会话 '+title : active ? '当前会话 '+title : '打开会话 '+title)
  if (active) open.setAttribute('aria-current','page')

  const rename=button('改名','session-action',()=>{void renameChatSession(session)},'pen')
  rename.setAttribute('aria-label','重命名会话 '+title)
  rename.disabled=locked
  const toggle=button(archived?'恢复':'归档','session-action',()=>{
    if (archived) void restoreChatSession(session)
    else void archiveChatSession(session)
  })
  toggle.setAttribute('aria-label',(archived?'恢复':'归档')+'会话 '+title)
  toggle.disabled=locked
  const actions=element('div','session-actions',rename,toggle)
  const row=element('div','session-item'+(active?' active':''),open,actions)
  row.setAttribute('role','listitem')
  return row
}
function renderSessions(force=false) {
  if (!force && !changed('sessions',[state.sessions,state.sessionId,sessionTab,sessionQuery,state.sessionBusy,online])) {
    renderChatTitle()
    return
  }
  renderChatTitle()
  const list=$('session-list')
  const empty=$('session-empty')
  const locked=!online || state.sessionBusy
  const rows=(state.sessions || []).filter(session=>{
    const archived=Boolean(session.archivedAt)
    if (sessionTab==='archived' ? !archived : archived) return false
    if (!sessionQuery) return true
    return [session.title,session.preview].some(value=>String(value || '').toLowerCase().includes(sessionQuery))
  })
  list.replaceChildren(...rows.map(sessionRow))
  if (!state.sessionId && !(state.sessions || []).length) {
    empty.textContent='正在加载会话…'
    empty.hidden=false
  } else if (!rows.length) {
    empty.textContent=sessionQuery ? '没有找到匹配的会话。' : sessionTab==='archived' ? '还没有归档会话。' : '还没有会话。'
    empty.hidden=false
  } else {
    empty.hidden=true
  }
  $('new-session').disabled=locked
  for (const tab of document.querySelectorAll('[data-session-tab]')) {
    tab.setAttribute('aria-pressed',String(tab.dataset.sessionTab===sessionTab))
  }
}
function resetConversationUi() {
  discardInput()
  if (voiceGuard) {
    if (voiceDraft.failed) voice.discardFailed()
    else voice.discard()
  }
  questionDrafts.clear()
  hiddenQuestions.clear()
  resetTypedRetry()
  chooseDocument({})
  if (draftView.isOpen) draftView.close()
  clearComposer()
  voiceOwnsComposer=false
  inputEpoch++
  setHeardCard(null)
  stopSpeech()
  renderGuard()
}
async function prepareSessionChange() {
  if (!online) return false
  if (state.sessionBusy) {
    notice('当前会话正在处理发言或等待确认，请完成后再切换或管理会话。')
    return false
  }
  if (localDraft()) {
    if (!window.confirm('切换或管理会话会清除当前未发送的输入。继续？')) return false
    resetConversationUi()
    await syncGuard()
  }
  if (state.guarded) {
    notice('还有发言待处理，请先完成或清空。')
    return false
  }
  return true
}
async function selectSession(id) {
  if (id===state.sessionId) return
  if (!await prepareSessionChange()) return
  if (!await act('selectSession',{sessionId:id})) return
  if (state.sessionId===id) {
    $('session-dialog').close()
    notice('已切换会话。')
  }
}
async function newChatSession() {
  if (!await prepareSessionChange()) return
  if (!await act('newSession')) return
  $('session-dialog').close()
  sessionTab='active'
  renderSessions(true)
  notice('已新开会话。')
  input.focus()
}
async function renameChatSession(session) {
  const next=window.prompt('重命名会话',session.title || '新会话')
  if (next===null) return
  const title=next.trim()
  if (!title) { notice('会话名称不能为空。'); return }
  if (title===(session.title || '')) return
  if (!await prepareSessionChange()) return
  if (!await act('renameSession',{sessionId:session.id,title})) return
  notice('已更新会话名称。')
}
async function archiveChatSession(session) {
  if (!window.confirm(`归档会话“${session.title || '未命名会话'}”？可在“已归档”中恢复。`)) return
  if (!await prepareSessionChange()) return
  const wasActive=session.id===state.sessionId
  if (!await act('archiveSession',{sessionId:session.id})) return
  notice(wasActive ? '会话已归档，已切换到其他会话。' : '会话已归档，可随时恢复。')
}
async function restoreChatSession(session) {
  if (!await prepareSessionChange()) return
  if (!await act('unarchiveSession',{sessionId:session.id})) return
  sessionTab='active'
  renderSessions(true)
  notice('会话已恢复。')
}
async function openArchivedSession(session) {
  if (!await prepareSessionChange()) return
  if (!await act('unarchiveSession',{sessionId:session.id})) return
  sessionTab='active'
  renderSessions(true)
  if (!await act('selectSession',{sessionId:session.id})) return
  $('session-dialog').close()
  notice('已恢复并打开会话。')
}
function applyState(fresh) {
  if (!fresh || !Array.isArray(fresh.messages) || (fresh.sequence ?? 0)<state.sequence) return
  const previous=state
  state={...empty,...fresh}
  const sessionChanged=Boolean(previous.sessionId) && previous.sessionId!==state.sessionId
  const traceChanged=Boolean(state.traceVersion && state.traceVersion!==previous.traceVersion)
  if (recoveredTyped && state.messages.some(m=>m.id===typedRetry?.payload.id && m.delivery==='done')) {
    if (retryInComposer) clearComposer()
    resetTypedRetry()
    void syncGuard()
  }
  if (Number.isInteger(state.runtime?.evaluationPort)) $('evaluation-link').href='http://127.0.0.1:'+state.runtime.evaluationPort+'/eval'
  if (sessionChanged) {
    resetConversationUi()
    replies.reset()
    replies.read(state,false)
    rendered.delete('messages')
    void syncGuard()
  }
  const queue=sessionChanged ? [] : replies.read(state,(connected || speechUnlocked) && online,enabledSpeech)
  if (!sessionChanged) updateSelection(previous)
  renderChat(previous.messages)
  if (sessionChanged) $('chat-feed').scrollTop=$('chat-feed').scrollHeight
  if (changed('tasks',[state.tasks,state.focusTaskId,state.sendPermission])) {
    keepDetails($('task-list'),[...state.tasks].reverse().map(t=>taskRow(t,state.focusTaskId,act,state.sendPermission)))
    $('tasks-count').textContent=state.tasks.length+' 项'
  }
  $('task-empty').hidden=Boolean(state.tasks.length)
  if(heardCard && !currentCard(heardCard))setHeardCard(null)
  renderPending()
  renderSessions()
  if (changed('expiry',state.approvals.map(a=>[a.id,a.expiresAt]))) {
    clearTimeout(expiryTimer)
    const expires=Math.min(...state.approvals.map(a=>Date.parse(a.expiresAt)).filter(Number.isFinite))
    if (Number.isFinite(expires)) expiryTimer=setTimeout(()=>{
      renderGuard()
      player.update(state,[])
      void refresh().catch(()=>{})
    },Math.max(0,expires-Date.now()+5))
  }
  renderHistorySidebar()
  const historySource=JSON.stringify([state.tasks,state.calendarEvents,state.sent,state.history])
  if(historySource!==historyEngineSource){historyEngineSource=historySource;scheduleHistoryRefresh()}
  $('mail-count').textContent=String(state.sent.length)
  $('mail-count').hidden=!state.sent.length
  draftView.update(state)
  if (panel?.kind==='trace' && traceChanged) scheduleTraceRefresh()
  if (panel) renderPanel()
  player.update(state,queue)
}
async function refresh() { applyState(await request('/api/state?clientId='+encodeURIComponent(clientId))) }
const TEMPO_PROVIDER_LABELS={llm:'语言模型',embedding:'语义向量',stt:'语音识别',tts:'语音合成'}
const TEMPO_PRIORITY_LABELS=['最低','低','较低','普通','高','最高']
const TEMPO_REMINDER_STATUS={pending:'待提醒',sending:'发送中',sent:'已提醒',failed:'发送失败',cancelled:'已取消'}
const TEMPO_TASK_STATUS={open:'进行中',done:'已完成',cancelled:'已取消'}
const TEMPO_VOICE_LABELS={coral:'温暖',alloy:'清晰',onyx:'沉稳'}
const VOLC_SPEECH_KEY_URL='https://console.volcengine.com/speech/new/setting/apikeys?projectName=default'
const VOLC_ARK_KEY_URL='https://console.volcengine.com/ark/region:ark+cn-beijing/apikey'
const tempoDayFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'short',day:'numeric',weekday:'short'})
const tempoClockFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hour12:false})
const tempoDateFormat=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})

function tempoProviders(){return tempo.providers?.length ? tempo.providers : (state.runtime?.providers || [])}
function tempoProvider(capability){return tempoProviders().find(item=>item.capability===capability)}
function tempoDay(iso){const time=Date.parse(iso);return Number.isFinite(time) ? tempoDayFormat.format(time) : ''}
function tempoClock(iso){const time=Date.parse(iso);return Number.isFinite(time) ? tempoClockFormat.format(time) : ''}
function tempoDateTime(iso){const time=Date.parse(iso);return Number.isFinite(time) ? tempoDateFormat.format(time) : ''}
function tempoInputValue(iso){
  if(!iso)return ''
  const time=Date.parse(iso)
  if(!Number.isFinite(time))return ''
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(time).replace(' ','T')
}
function tempoIsoValue(value){
  if(!value)return ''
  const normalized=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? value+':00+08:00' : value+'+08:00'
  const time=Date.parse(normalized)
  return Number.isFinite(time) ? new Date(time).toISOString() : ''
}
async function tempoRequest(path,{method='GET',body}={}){
  let response
  try {
    response=await fetch(path,{method,headers:body===undefined ? {} : {'Content-Type':'application/json'},
      body:body===undefined ? undefined : JSON.stringify(body),signal:AbortSignal.timeout(100000)})
  } catch { throw Error('暂时无法连接本地服务，请检查工作台是否正在运行。') }
  const data=await response.json().catch(()=>({}))
  if(!response.ok) throw Object.assign(Error(data.error || '操作尚未完成，请重试。'),{status:response.status,data})
  return data
}
async function refreshTempo(render=true,quiet=false){
  try {
    const data=await tempoRequest('/api/tempo/state')
    tempo={...tempo,...data}
    if(!Array.isArray(tempo.reminders))tempo.reminders=[]
    for(const item of tempo.notifications || []){
      if(item.readAt || shownTempoNotifications.has(item.id))continue
      shownTempoNotifications.add(item.id)
      notice('提醒：'+(item.body || item.title || '你有一条新的提醒'))
    }
    const historySource=JSON.stringify(tempo.tasks)
    if(historySource!==historyTempoSource){historyTempoSource=historySource;scheduleHistoryRefresh()}
    renderVoiceRoles()
    if(render && panel){rendered.delete('panel');renderPanel()}
  } catch(error) {
    if(!quiet)notice(error.message)
  }
}
function renderHistorySidebar(){
  const panelNode=$('history-panel')
  const list=$('history-list')
  const root=$('history-root')
  const hasData=historyFiles.loaded || Boolean(historyError)
  panelNode.hidden=!hasData
  if(!hasData)return
  root.textContent=historyFiles.root ? '用户工作区 · '+historyFiles.root : ''
  if(historyError){
    list.replaceChildren(element('p','meta',historyError))
    return
  }
  const visible=historyFiles.items.slice(0,10)
  const rows=visible.map(item=>workspaceFileRow(item,()=>void openHistoryFile(item.path)))
  if(historyFiles.items.length>visible.length) rows.push(button('查看全部工作区文档','plain-button small',()=>openPanel('history')))
  else if(historyFiles.items.length) rows.push(button('在窗口中查看','plain-button small',()=>openPanel('history')))
  if(!rows.length) rows.push(element('p','meta','没有可展示的文档。'))
  list.replaceChildren(...rows)
}
function scheduleHistoryRefresh(delay=900){
  clearTimeout(historyRefreshTimer)
  historyRefreshTimer=setTimeout(()=>void refreshHistoryFiles(),delay)
}
async function refreshHistoryFiles(){
  try {
    const data=await tempoRequest('/api/tempo/workspace-files')
    historyFiles={loaded:true,root:data.root || '',items:Array.isArray(data.items)?data.items:[],truncated:data.truncated===true}
    historyError=''
  } catch(error) {
    historyFiles={loaded:true,root:'',items:[],truncated:false}
    historyError=error.message
  }
  renderHistorySidebar()
  if(panel?.kind==='history'){rendered.delete('panel');renderPanel()}
}
async function openHistoryFile(path){
  try {
    historyFile=await tempoRequest('/api/tempo/workspace-files/content?path='+encodeURIComponent(path))
    panel={kind:'history'}
    rendered.delete('panel')
    renderPanel()
    if(!dialog.open)dialog.showModal()
  } catch(error){showTempoError(error)}
}
function showTempoError(error){
  const suggestions=error?.data?.suggestions
  const hint=Array.isArray(suggestions) && suggestions.length
    ? ' 建议时段：'+suggestions.slice(0,3).map(item=>tempoDateTime(item.startAt)+'–'+tempoClock(item.endAt)).join('；')
    : ''
  notice((error?.message || '操作尚未完成')+hint)
}
async function tempoRun(work){
  try {
    await work()
    await refreshTempo(false,true)
    scheduleHistoryRefresh()
    if(panel){rendered.delete('panel');renderPanel()}
  } catch(error) { showTempoError(error) }
}
function tempoField(label,control){
  return element('label','tempo-field',element('span','tempo-field-label',label),control)
}
function tempoTextInput(type,name,value=''){
  const input=document.createElement('input')
  input.type=type
  input.name=name
  input.value=value
  return input
}
function tempoTextArea(name,value=''){
  const input=document.createElement('textarea')
  input.name=name
  input.rows=3
  input.value=value
  return input
}
function tempoSelect(name,choices,value){
  const input=document.createElement('select')
  input.name=name
  for(const [optionValue,label] of choices){
    const option=document.createElement('option')
    option.value=optionValue
    option.textContent=label
    input.append(option)
  }
  input.value=value
  return input
}
function tempoReminderRow(reminder){
  const row=element('div','tempo-reminder',
    element('span','meta','提醒 '+tempoDateTime(reminder.remindAt)+' · '+(TEMPO_REMINDER_STATUS[reminder.status] || reminder.status)))
  if(reminder.lastError)row.append(element('span','meta','失败原因：'+reminder.lastError))
  if(['pending','failed','sending'].includes(reminder.status)){
    row.append(button('延后 10 分钟','quiet-button',()=>{void tempoRun(()=>tempoRequest('/api/tempo/reminders/'+encodeURIComponent(reminder.id)+'/snooze',{method:'POST',body:{minutes:10}}))}),
      button('延后 1 小时','quiet-button',()=>{void tempoRun(()=>tempoRequest('/api/tempo/reminders/'+encodeURIComponent(reminder.id)+'/snooze',{method:'POST',body:{minutes:60}}))}),
      button('取消提醒','quiet-button',()=>{void tempoRun(()=>tempoRequest('/api/tempo/reminders/'+encodeURIComponent(reminder.id)+'/cancel',{method:'POST'}))}))
  }
  return row
}
function tempoTaskItem(task){
  const item=element('li','tempo-item')
  item.append(element('div','tempo-item-head',element('strong','',task.title),element('span','tempo-badge',task.kind==='calendar_event'?'日程':'任务')))
  const meta=element('div','tempo-item-meta')
  if(task.kind==='calendar_event' && task.calendar){
    const from=element('time','',tempoClock(task.calendar.startAt))
    const until=element('time','',tempoClock(task.calendar.endAt))
    from.dateTime=task.calendar.startAt
    until.dateTime=task.calendar.endAt
    meta.append(element('span','meta',tempoDay(task.calendar.startAt)+' · ',from,'–',until))
    if(task.calendar.location)meta.append(element('span','meta',' · '+task.calendar.location))
  }
  if(task.dueAt)meta.append(element('span','meta','截止 '+tempoDateTime(task.dueAt)))
  meta.append(element('span','meta','优先级 '+(TEMPO_PRIORITY_LABELS[task.priority] ?? task.priority)))
  meta.append(element('span','task-status'+(task.status==='done'?' good':''),TEMPO_TASK_STATUS[task.status] || task.status))
  item.append(meta)
  if(task.description)item.append(element('p','meta',task.description))
  const actions=element('div','action-row')
  actions.append(button('编辑','secondary small',()=>{
    tempoEditing=task
    rendered.delete('panel')
    renderPanel()
    $('dialog-content').scrollTop=0
  }))
  if(task.status==='open')actions.append(button('完成','primary small',()=>{void tempoRun(()=>tempoRequest('/api/tempo/tasks/'+encodeURIComponent(task.id)+'/complete',{method:'POST',body:{expectedRevision:task.revision}}))}))
  actions.append(button('删除','secondary small',()=>{
    if(!window.confirm('删除这个任务？'))return
    void tempoRun(async()=>{
      await tempoRequest('/api/tempo/tasks/'+encodeURIComponent(task.id)+'?expectedRevision='+encodeURIComponent(task.revision),{method:'DELETE'})
      if(tempoEditing?.id===task.id)tempoEditing=null
    })
  }))
  item.append(actions)
  for(const reminder of (tempo.reminders || []).filter(entry=>entry.taskId===task.id))item.append(tempoReminderRow(reminder))
  return item
}
function tempoTaskSection(title,tasks,emptyText){
  const section=element('div','tempo-section',element('h4','tempo-heading',title))
  if(tasks.length)section.append(element('ul','tempo-items',...tasks.map(tempoTaskItem)))
  else section.append(element('p','meta',emptyText))
  return section
}
function tempoSearchResult(){
  if(!tempoSearch)return null
  const block=element('div','tempo-search-result')
  block.append(element('p','meta',(tempoSearch.mode==='vector'?'语义检索':'关键词检索')+'：'+(tempoSearch.query || '')))
  if(tempoSearch.degraded)block.append(element('p','notice-inline',tempoSearch.degraded))
  const tasks=tempoSearch.tasks || []
  const documents=tempoSearch.documents || []
  if(!tasks.length && !documents.length)block.append(element('p','meta','没有找到匹配的任务或文档。'))
  for(const hit of tasks)block.append(element('div','tempo-hit',element('strong','',hit.task.title),element('span','meta',' · '+(hit.task.kind==='calendar_event'?'日程':'任务')),
    element('p','meta',hit.snippet || hit.task.description || '')))
  for(const hit of documents)block.append(element('div','tempo-hit',element('strong','',hit.document.name),element('span','meta',' · 文档'),
    element('p','meta',hit.snippet || '')))
  return block
}
function tempoForm(){
  const editing=tempoEditing
  const kind=editing?.kind || 'calendar_event'
  const form=element('form','tempo-form')
  const title=tempoTextInput('text','title',editing?.title || '')
  title.required=true
  title.placeholder='例如：产品评审 / 准备周报'
  const kindSelect=tempoSelect('kind',[['calendar_event','日程（日历）'],['general','待办任务']],kind)
  kindSelect.disabled=Boolean(editing)
  const priority=tempoSelect('priority',TEMPO_PRIORITY_LABELS.map((label,index)=>[String(index),label]),String(editing?.priority ?? 3))
  const start=tempoTextInput('datetime-local','startAt',tempoInputValue(editing?.calendar?.startAt))
  const end=tempoTextInput('datetime-local','endAt',tempoInputValue(editing?.calendar?.endAt))
  const due=tempoTextInput('datetime-local','dueAt',tempoInputValue(editing?.dueAt))
  const location=tempoTextInput('text','location',editing?.calendar?.location || '')
  location.placeholder='可选'
  const description=tempoTextArea('description',editing?.description || '')
  const reminder=tempoTextInput('number','reminderMinutes',editing ? '0' : (kind==='calendar_event' ? '15' : '0'))
  reminder.min='0'
  reminder.max='10080'
  reminder.step='1'
  if(!editing)kindSelect.addEventListener('change',()=>{reminder.value=kindSelect.value==='calendar_event' ? '15' : '0'})
  const submit=element('button','primary small',editing ? '保存修改' : '创建')
  submit.type='submit'
  const actions=element('div','action-row',submit)
  if(editing)actions.append(button('取消编辑','secondary small',()=>{tempoEditing=null;rendered.delete('panel');renderPanel()}))
  form.append(
    element('div','tempo-form-head',element('h4','tempo-heading',editing ? '编辑任务' : '新建任务'),element('span','meta','时间按上海时区填写')),
    tempoField('标题',title),
    element('div','tempo-form-row',tempoField('类型',kindSelect),tempoField('优先级',priority)),
    element('div','tempo-form-row',tempoField('开始时间（日程）',start),tempoField('结束时间（日程）',end)),
    element('div','tempo-form-row',tempoField('截止时间（待办）',due),tempoField('地点',location)),
    tempoField('描述',description),
    tempoField(editing ? '新增提醒（提前分钟，0 不新增）' : '提前提醒（分钟，0 不提醒）',reminder),
    actions)
  form.addEventListener('submit',async event=>{
    event.preventDefault()
    if(form.dataset.busy)return
    form.dataset.busy='1'
    try {
      const selectedKind=editing ? editing.kind : kindSelect.value
      const name=title.value.trim()
      if(!name){notice('请输入任务标题。');return}
      const startAt=selectedKind==='calendar_event' ? tempoIsoValue(start.value) : ''
      const endAt=selectedKind==='calendar_event' ? tempoIsoValue(end.value) : ''
      const dueAt=tempoIsoValue(due.value)
      if(selectedKind==='calendar_event' && (!startAt || !endAt)){notice('日程需要开始时间和结束时间。');return}
      if(selectedKind==='calendar_event' && Date.parse(endAt)<=Date.parse(startAt)){notice('结束时间必须晚于开始时间。');return}
      const payload={title:name,description:description.value.trim(),kind:selectedKind,priority:Number(priority.value)}
      if(dueAt)payload.dueAt=dueAt
      if(selectedKind==='calendar_event')Object.assign(payload,{startAt,endAt,timeZone:'Asia/Shanghai',location:location.value.trim()})
      const minutes=Number(reminder.value || 0)
      const base=startAt || dueAt
      const reminderPayload=minutes>0 && base
        ? {remindAt:new Date(Date.parse(base)-minutes*60000).toISOString(),channel:'in-app',message:name+'即将开始'}
        : null
      if(editing){
        await tempoRequest('/api/tempo/tasks/'+encodeURIComponent(editing.id),{method:'PATCH',body:{...payload,expectedRevision:editing.revision}})
        if(reminderPayload)await tempoRequest('/api/tempo/reminders',{method:'POST',body:{taskId:editing.id,...reminderPayload}})
      } else {
        await tempoRequest('/api/tempo/tasks',{method:'POST',body:{...payload,...(reminderPayload ? {reminders:[reminderPayload]} : {})}})
      }
      tempoEditing=null
      await refreshTempo(false,true)
      rendered.delete('panel')
      renderPanel()
    } catch(error) { showTempoError(error) }
    finally { delete form.dataset.busy }
  })
  return form
}
function tempoFileBase64(file){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader()
    reader.onerror=()=>reject(Error('读取文件失败'))
    reader.onload=()=>{const value=String(reader.result || '');resolve(value.includes(',') ? value.slice(value.indexOf(',')+1) : value)}
    reader.readAsDataURL(file)
  })
}
function tempoCalendarPanel(){
  const wrap=element('div','tempo-panel')
  const searchForm=element('form','tempo-search')
  const query=tempoTextInput('search','q',tempoSearch?.query || '')
  query.placeholder='语义搜索任务、日程和文档'
  const submit=element('button','primary small','搜索')
  submit.type='submit'
  searchForm.append(query,submit,button('清除','secondary small',()=>{tempoSearch=null;rendered.delete('panel');renderPanel()}))
  searchForm.addEventListener('submit',async event=>{
    event.preventDefault()
    const q=query.value.trim()
    if(!q){notice('请输入搜索内容。');return}
    try {
      tempoSearch=await tempoRequest('/api/tempo/search?q='+encodeURIComponent(q)+'&type=all&limit=8')
      rendered.delete('panel')
      renderPanel()
    } catch(error) { showTempoError(error) }
  })
  wrap.append(searchForm)
  const result=tempoSearchResult()
  if(result)wrap.append(result)
  wrap.append(tempoForm())
  const calendarTasks=(tempo.tasks || []).filter(task=>task.kind==='calendar_event' && task.status!=='cancelled')
    .sort((a,b)=>Date.parse(a.calendar?.startAt || '')-Date.parse(b.calendar?.startAt || ''))
  const generalTasks=(tempo.tasks || []).filter(task=>task.kind==='general' && task.status!=='cancelled')
    .sort((a,b)=>Date.parse(a.dueAt || '')-Date.parse(b.dueAt || ''))
  wrap.append(tempoTaskSection('任务日程',calendarTasks,'还没有任务日程。'))
  wrap.append(element('div','tempo-section',element('h4','tempo-heading','对话添加的日程'),calendarView(state.calendarEvents)))
  wrap.append(tempoTaskSection('待办任务',generalTasks,'还没有待办任务。'))
  const documents=tempo.documents || []
  const documentSection=element('div','tempo-section',element('h4','tempo-heading','知识库'))
  const upload=element('div','tempo-upload')
  const fileInput=document.createElement('input')
  fileInput.type='file'
  fileInput.accept='.md,.txt,.docx,.pdf,text/plain,text/markdown,application/pdf'
  const uploadButton=button('上传文档','secondary small',async()=>{
    const file=fileInput.files?.[0]
    if(!file){notice('请选择要上传的文档。');return}
    uploadButton.disabled=true
    try {
      const contentBase64=await tempoFileBase64(file)
      await tempoRequest('/api/tempo/documents',{method:'POST',body:{name:file.name,contentBase64,mimeType:file.type || undefined}})
      fileInput.value=''
      await refreshTempo(false,true)
      rendered.delete('panel')
      renderPanel()
    } catch(error) { showTempoError(error) }
    finally { uploadButton.disabled=false }
  })
  upload.append(fileInput,uploadButton)
  documentSection.append(upload,element('p','meta','支持 .md、.txt、.docx 和带文字层的 .pdf，单文件 10 MB 以内。'))
  if(documents.length){
    const list=element('ul','tempo-documents')
    for(const doc of documents){
      list.append(element('li','',element('strong','',doc.name),element('span','meta',' · '+Math.max(1,Math.round(doc.sizeBytes/1024))+' KB'),
        button('删除','quiet-button',()=>{if(!window.confirm('删除这份文档？'))return;void tempoRun(()=>tempoRequest('/api/tempo/documents/'+encodeURIComponent(doc.id),{method:'DELETE'}))})))
    }
    documentSection.append(list)
  } else documentSection.append(element('p','meta','还没有上传文档。'))
  wrap.append(documentSection)
  const notifications=tempo.notifications || []
  const notificationSection=element('div','tempo-section',element('h4','tempo-heading','提醒通知'))
  if(notifications.length){
    for(const note of notifications){
      const card=element('div','tempo-notification',element('strong','',note.title),element('span','meta',' · '+tempoDateTime(note.createdAt)),
        element('p','meta',note.body))
      if(note.readAt)card.append(element('span','meta','已读'))
      else card.append(button('标为已读','quiet-button',()=>{void tempoRun(()=>tempoRequest('/api/tempo/notifications/'+encodeURIComponent(note.id)+'/read',{method:'POST'}))}))
      notificationSection.append(card)
    }
  } else notificationSection.append(element('p','meta','还没有提醒通知。'))
  wrap.append(notificationSection)
  return wrap
}
function tempoProviderPanel(){
  const wrap=element('div','tempo-providers')
  wrap.append(element('p','meta','供应商由本机环境变量或 .env 决定，修改后重启服务生效；密钥不会写入浏览器。'))
  const providers=tempoProviders()
  for(const capability of ['llm','embedding','stt','tts']){
    const item=providers.find(entry=>entry.capability===capability)
    const card=element('section','tempo-provider-card',
      element('div','tempo-item-head',element('strong','',TEMPO_PROVIDER_LABELS[capability]),element('span','task-status'+(item?.available?' good':''),item?.available ? '可用' : '不可用')),
      element('p','meta',item ? (item.id+(item.model?' · '+item.model:'')) : '未注册供应商'))
    if(item?.reason)card.append(element('p','meta','原因：'+item.reason))
    if(item?.voices?.length)card.append(element('p','meta','可用音色：'+item.voices.map(voice=>TEMPO_VOICE_LABELS[voice] || voice).join('、')))
    wrap.append(card)
  }
  wrap.append(element('div','action-row',
    button('打开火山语音控制台（申请语音 Key）','primary small',()=>window.open(VOLC_SPEECH_KEY_URL,'_blank','noopener,noreferrer')),
    button('打开火山方舟控制台（申请方舟 Key）','secondary small',()=>window.open(VOLC_ARK_KEY_URL,'_blank','noopener,noreferrer')),
    button('重新检查','secondary small',()=>{void refreshTempo(true,false)})))
  wrap.append(element('div','tempo-provider-help',
    element('p','','语音识别/合成：默认使用 OPENAI_API_KEY；火山用 TEMPO_STT_PROVIDER=volcengine、TEMPO_TTS_PROVIDER=volcengine，并设置 VOLC_STT_APP_ID / VOLC_STT_TOKEN、VOLC_TTS_APP_ID / VOLC_TTS_TOKEN。'),
    element('p','','语言模型：TEMPO_LLM_PROVIDER=openai|deepseek|volcengine，并配置 OPENAI_API_KEY、DEEPSEEK_API_KEY 或 ARK_API_KEY / ARK_MODEL。'),
    element('p','meta','火山语音 Key 页面：'+VOLC_SPEECH_KEY_URL)))
  return wrap
}
function renderVoiceRoles(){
  const select=$('voice-role')
  if(!select)return
  const tts=tempoProvider('tts')
  const voices=tts?.voices?.length ? tts.voices : ['coral','alloy','onyx']
  select.replaceChildren(...voices.map(value=>{
    const option=document.createElement('option')
    option.value=value
    option.textContent=TEMPO_VOICE_LABELS[value] || value
    return option
  }))
  if(!voices.includes(voiceRole))voiceRole=voices[0] || 'coral'
  select.value=voiceRole
  select.disabled=Boolean(tts && !tts.available)
}

async function act(type, fields={}) {
  const id=fields.approvalId || fields.questionId || fields.memoryId || fields.taskId || fields.sessionId || ''
  const key=type+':'+id
  if (activeActions.has(key)) return false
  const focused=type==='focus' && state.tasks.find(t=>t.id===fields.taskId)
  const focusRef=focused && {taskId:focused.id,revision:focused.revision}
  if (focusRef) chooseDocument(focusRef)
  if (type==='approve') {
    const blocked=approvalAvailability(state,id,localDraft(),online && guardReady)
    if (blocked) { notice(blocked); return false }
  }
  const direct=type==='confirmDraft'
  if (direct && (!online || !guardReady || localDraft() || state.guarded)) {
    await sendIssue('还有发言待处理，请处理后再发送。')
    return false
  }
  let sendKey
  if (direct) {
    sendKey=JSON.stringify([fields.taskId,fields.draftRevision,fields.sendPermissionVersion,state.sendContextId])
    if (!sendRequestIds.has(sendKey)) sendRequestIds.set(sendKey,crypto.randomUUID())
    fields={...fields,sendContextId:state.sendContextId,requestId:sendRequestIds.get(sendKey)}
  }
  activeActions.add(key)
  renderGuard()
  try {
    const result=await request('/api/action',{type,...fields})
    applyState(result.state)
    if (sendKey) sendRequestIds.delete(sendKey)
    return true
  } catch (error) {
    if (focusRef && selectedDocument===focusRef) chooseDocument({})
    if (sendKey && error.status>=400 && error.status<500) sendRequestIds.delete(sendKey)
    await refresh().catch(()=>{})
    if (['confirmDraft','requestSend','revokeSendPermission'].includes(type)) await sendIssue(error.message)
    else notice(error.message)
    return false
  } finally { activeActions.delete(key); renderGuard() }
}
function updateConnection(value,details={}) {
  const was=connected
  connected=value
  $('voice-stage').classList.toggle('connected',value)
  $('voice-connect').setAttribute('aria-pressed',String(value))
  $('connect-label').textContent=value ? '挂断语音' : '连接语音'
  $('voice-connect').firstElementChild.replaceChildren(icon(value ? 'phone' : 'mic'))
  if(!value && details.releasedHold){
    if(details.connectionId)finalizingHolds.add(details.connectionId)
    renderFn()
    return
  }
  if(was && !value){fnHeld=false;releaseCapture();renderFn()}
  if (was===value) return
  replies.reset()
  replies.read(state,false)
  if (!value) {
    setHeardCard(null)
    stopSpeech()
    if (leaving) return
    guardReady=false
    const sendContextId=state.sendContextId
    void control(async()=>{
      const data=await request('/api/disconnect',{sendContextId})
      applyState(data.state)
    }).catch(err=>notice(err.message))
    void syncGuard(true)
  }
}
function showDraft(draft) {
  const previous=voiceDraft
  voiceDraft=draft
  const showRetry=draft.retrying && !draft.hasComposerDraft && (voiceOwnsComposer || !input.value)
  if (draft.hasComposerDraft || showRetry) {
    const start=input.selectionStart, end=input.selectionEnd, old=input.value
    const next=showRetry ? draft.retryText : draft.composerText
    if (next!==old) {
      input.value=next
      if (document.activeElement===input && end<old.length && next.startsWith(old)) input.setSelectionRange(start,end)
    }
    voiceOwnsComposer=true
  } else if (voiceOwnsComposer) {
    if (draft.submitting || draft.cleared) clearComposer()
    voiceOwnsComposer=false
  }
  if (draft.hasPending) {
    $('voice-status').textContent=draft.failed ? '有一段未能识别' : draft.submitting ? '正在提交'
      : draft.retrying ? '发言已保留，可重试提交' : draft.waitingFinal ? captureStatus
      : draft.edited || draft.recovered || voiceMode==='manual' ? '待提交' : '准备自动提交'
  } else if (previous.hasPending || draft.cleared) {
    $('voice-status').textContent=connected ? '语音已连接' : '麦克风未连接'
  }
  void syncGuard()
}
function discardInput() {
  if (input.readOnly) return
  if (voiceOwnsComposer) {
    if (voiceDraft.failed) voice.discardFailed()
    else voice.discard()
  } else {
    input.value=''
    typedChanged()
  }
}
async function sendIssue(message) {
  notice(message)
  if (enabledSpeech && !voiceGuard && (connected || speechUnlocked)) {
    stopSpeech()
    await voice.speak(message,{voice:voiceRole})
  }
}
async function finishSend(turnId,ack,empty,fromVoice,connectionId) {
  if (!ack?.approvalId && !ack?.prepareSendTaskId) return
  await syncGuard()
  if (selectedDocument && ack.approvalId) {
    const turn=state.messages.find(m=>m.id===turnId)
    const frozen=turn?.draftId ? {taskId:turn.draftId,revision:turn.draftRevision} : state.approvals.find(a=>a.id===ack.approvalId)
    if (!sameDocument(selectedDocument,frozen)) {
      await sendIssue('选择的草稿已更改，请重新确认要发送的版本。')
      return
    }
  }
  if (!empty || (fromVoice && !connected && !finalizingHolds.has(connectionId)) || !online || localDraft() || !guardReady || inputEpoch!==ack.epoch) {
    await sendIssue('还有输入待处理，本次确认已暂停。请处理发言后重新确认发送。')
    return
  }
  const action=ack.approvalId ? {type:'confirmSpoken',approvalId:ack.approvalId}
    : {type:'confirmPreparedSend',taskId:ack.prepareSendTaskId}
  try {
    const result=await request('/api/action',{...action,turnId})
    applyState(result.state)
  } catch(error) { await sendIssue(error.message) }
}
function sendAcknowledgement(snapshot,id) {
  const turn=snapshot.messages.find(message=>message.id===id)
  return {approvalId:turn?.speechApprovalId,prepareSendTaskId:turn?.prepareSendTaskId}
}
voice=createVoice({
  getSendTarget:()=>sendTarget(true),
  getComposerText:()=>!voiceOwnsComposer ? input.value : '',
  onConnection:updateConnection,
  onHoldClosing:id=>{if(id)finalizingHolds.add(id)},
  onHoldSettled:id=>{finalizingHolds.delete(id);renderFn()},
  onDraft:showDraft,
  onError:notice,
  onStatus:status=>{
    if (status==='正在听' || status==='等你说完') {
      captureStatus=status==='正在听' ? '正在听写…' : '正在整理听写…'
      $('voice-status').textContent=captureStatus
    } else if (!voiceDraft.hasPending) $('voice-status').textContent=status
  },
  onGuard:active=>{
    voiceGuard=active
    if (active) stopSpeech()
    void syncGuard()
  },
  onControl:command=>{
    if(command.type==='submit') {
      if(!$('retry-previous').hidden && !$('retry-previous').disabled) $('retry-previous').click()
      else if(!$('send-text').disabled) $('composer').requestSubmit()
    }
    if(command.type==='discard') discardInput()
    if(command.type==='auto' || command.type==='manual')setMode(command.type)
    if(command.type==='speechOn' || command.type==='speechOff')setSpeech(command.type==='speechOn')
    if(command.type==='voice')setRole(command.voice)
    if(command.type==='hangup')voice.disconnect()
  },
  onSubmit:createVoiceSubmitter(()=>inputEpoch,async payload=>{
    const result=await request('/api/message',payload)
    applyState(result.state)
    return sendAcknowledgement(result.state,payload.id)
  }),
  onDelivered:(payload,ack,empty)=>finishSend(payload.id,ack,empty,true,payload.connectionId),
  onTrace:event=>{
    if (event.type==='voice.onset') { inputEpoch++;player.stop(event.segmentId) }
    void request('/api/trace',event).catch(()=>{})
  }
})
function setMode(mode) {
  voiceMode=mode
  remember('mode',mode)
  voice.setMode(mode)
  for (const btn of document.querySelectorAll('[data-mode]')) btn.setAttribute('aria-pressed',String(btn.dataset.mode===mode))
}
setMode(voiceMode)
for (const btn of document.querySelectorAll('[data-mode]')) btn.onclick=()=>setMode(btn.dataset.mode)
function releaseCapture(lease=captureLease){
  if(!lease)return
  if(lease===captureLease)captureLease=null
  void request('/api/hotkey/release',lease).catch(()=>{})
}
function endFnCapture(){
  if(!fnHeld)return
  fnHeld=false
  connecting=false
  void voice.releaseCapture().catch(error=>notice(error.message))
  releaseCapture()
  $('connect-label').textContent='连接语音'
  renderFn()
}
async function startCapture(pushToTalk=false){
  if(connecting || !online || !hotkeySession || leaving)return
  const stt=tempoProvider('stt')
  const voiceReady=state.runtime?.voiceConfigured!==undefined ? state.runtime.voiceConfigured : stt ? stt.available : state.runtime?.configured!==false
  if (!voiceReady) {
    openPanel('providers')
    notice('尚未配置语音识别服务。请点底部“供应商”查看状态，或先输入文字。')
    return
  }
  connecting=true
  const lease={session:hotkeySession,capture:crypto.randomUUID(),fn:pushToTalk}
  captureLease=lease
  renderFn()
  if(!connected)$('connect-label').textContent='正在连接…'
  try {
    await request('/api/hotkey/claim',lease)
    if(captureLease!==lease || hotkeySession!==lease.session || !online || leaving || (pushToTalk && !fnHeld)){
      releaseCapture(lease);return
    }
    await voice.connect({pushToTalk:pushToTalk||fnHeld})
  } catch (err) {
    if(captureLease!==lease)return
    releaseCapture(lease)
    fnHeld=false
    const message={NotAllowedError:'浏览器尚未获得麦克风权限，请在地址栏允许访问后重试。',NotFoundError:'未找到麦克风，请检查输入设备后重试。',NotReadableError:'无法读取麦克风，请检查系统的输入设备与权限。'}[err.name]
    notice(message || err.message)
  } finally {
    if(captureLease===lease || !captureLease){
      connecting=false
      $('connect-label').textContent=connected?'挂断语音':'连接语音'
      renderFn()
    }
  }
}
$('voice-connect').onclick=()=>{
  if(fnHeld){endFnCapture();return}
  if(connected)voice.disconnect()
  else void startCapture()
}
$('discard-input').onclick=discardInput
$('clear-chat').onclick=async()=>{
  if(!window.confirm('清空当前会话？未发送的输入也会清除；任务、邮件、历史草稿、日历和记忆会保留。'))return
  resetConversationUi()
  await syncGuard()
  if (state.guarded) { notice('还有发言待处理，请稍后再清空。'); return }
  if(!await act('clearConversation'))return
  resetConversationUi()
  notice('已清空当前会话。任务、邮件、历史草稿、日历和记忆已保留。')
  input.focus()
}
$('new-session').onclick=()=>{ void newChatSession() }
$('open-sessions').onclick=()=>{
  renderSessions(true)
  $('session-dialog').showModal()
  $('session-search').focus()
}
$('close-session-dialog').onclick=()=>$('session-dialog').close()
$('session-dialog').addEventListener('click',event=>{
  if (event.target===$('session-dialog')) $('session-dialog').close()
})
$('session-search').addEventListener('input',event=>{
  sessionQuery=event.target.value.trim().toLowerCase()
  renderSessions()
})
for (const tab of document.querySelectorAll('[data-session-tab]')) {
  tab.onclick=()=>{
    sessionTab=tab.dataset.sessionTab
    renderSessions()
  }
}
$('stop-speaking').onclick=stopSpeech
function renderSpeechToggle() {
  const toggle=$('play-toggle')
  toggle.setAttribute('aria-pressed',String(enabledSpeech))
  toggle.title='使用当前语音供应商朗读时伴的新回复'
  toggle.firstElementChild.replaceChildren(icon(enabledSpeech ? 'volume' : 'mute'))
  toggle.lastElementChild.textContent=enabledSpeech ? '自动播报已开启' : '自动播报已关闭'
}
function setSpeech(value) {
  enabledSpeech=value
  remember('speech',enabledSpeech ? 'on' : 'off')
  if (!enabledSpeech) { stopSpeech();setHeardCard(null) }
  else void unlockSpeech()
  renderSpeechToggle()
}
$('play-toggle').onclick=()=>setSpeech(!enabledSpeech)
function setRole(role) {
  const options=[...$('voice-role').options].map(option=>option.value)
  if(!options.includes(role))role=options[0] || 'coral'
  voiceRole=role
  $('voice-role').value=role
  remember('voiceRole',role)
}
renderVoiceRoles()
setRole(voiceRole)
$('voice-role').onchange=()=>{setRole($('voice-role').value);void unlockSpeech()}
renderSpeechToggle()
function typedChanged() {
  inputEpoch++
  if (voiceOwnsComposer) {
    if (!voice.editComposer(input.value)) input.value=voiceDraft.composerText
  } else {
    if (!input.value.trim()) typedBinding=undefined
    else typedBinding??=sendTarget(false)
    remember('composerBinding',JSON.stringify(typedBinding ?? null))
    remember('composerText',input.value)
  }
  if (retryInComposer) resetTypedRetry()
  void syncGuard()
}
function clearComposer() {
  input.value=''
  typedBinding=undefined
  remember('composerText','')
  remember('composerBinding','null')
}
function resetTypedRetry() {
  typedRetry=null
  retryInComposer=false
  recoveredTyped=false
  remember('composerOutgoing','')
}
input.oninput=typedChanged
input.addEventListener('keydown',event=>{
  if (event.key==='Enter' && !event.shiftKey && !event.isComposing && event.keyCode!==229) {
    event.preventDefault()
    if (!$('send-text').disabled) $('composer').requestSubmit()
  }
})
$('composer').onsubmit=async event=>{
  event.preventDefault()
  const text=input.value.trim()
  if ($('send-text').disabled || !text) return
  input.focus()
  void unlockSpeech()
  if (voiceOwnsComposer) {
    voiceSending=true
    renderGuard()
    try { await (voiceDraft.retrying ? voice.retry() : voice.submit()) }
    catch (error) { notice(error.message) }
    finally { voiceSending=false; renderGuard() }
    return
  }
  const attempt=typedRetry || {raw:input.value,binding:typedBinding,epoch:inputEpoch,payload:{
    id:crypto.randomUUID(),text,mode:'typed',...typedBinding,questionId:state.questions.length===1 ? state.questions[0].id : null
  }}
  clearComposer()
  await sendTyped(attempt)
}
async function sendTyped(attempt) {
  const {payload,epoch}=attempt
  let ack
  typedRetry=null
  retryInComposer=false
  recoveredTyped=false
  typedSending=true
  remember('composerOutgoing',JSON.stringify({...attempt,visible:false}))
  void syncGuard()
  try {
    const result=await request('/api/message',payload)
    applyState(result.state)
    ack=sendAcknowledgement(result.state,payload.id)
    remember('composerOutgoing','')
  } catch (err) {
    typedRetry=attempt
    if (!voiceOwnsComposer && !input.value) {
      input.value=attempt.raw
      typedBinding=attempt.binding
      remember('composerText',input.value)
      remember('composerBinding',JSON.stringify(typedBinding ?? null))
      retryInComposer=true
    }
    remember('composerOutgoing',JSON.stringify({...attempt,visible:retryInComposer}))
    notice(err.message)
  }
  finally {
    typedSending=false
    void syncGuard()
  }
  if (ack) await finishSend(payload.id,{...ack,epoch},true,false)
}
$('retry-previous').onclick=async()=>{
  if (typedRetry) await sendTyped(typedRetry)
  else if (voiceDraft.retrying) await voice.retry()
}
for (const btn of document.querySelectorAll('[data-example]')) btn.onclick=()=>{
  if (input.readOnly) return
  input.value=btn.dataset.example
  typedChanged()
  input.focus()
}

function traceDuration(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return ''
  const value=Number(ms)
  return value<1000 ? Math.round(value)+' ms' : (value/1000).toFixed(value<10000?2:1)+' s'
}
function traceStatusLabel(status) {
  return ({running:'进行中',ok:'已完成',error:'失败'})[status] || status || '未知'
}
function traceJsonText(value) {
  if (value === null || value === undefined || value === '') return '（空）'
  return typeof value === 'string' ? value : JSON.stringify(value,null,2)
}
function traceRootButton(item) {
  const node=element('button','trace-root'+(item.id===traceList.selectedId?' selected':''),
    element('span','trace-root-line',element('span','trace-dot '+item.status),element('span','trace-root-name',item.name)),
    element('span','trace-root-meta',[dateLabel(item.startedAt,true),traceDuration(item.durationMs),item.spanCount+' 个节点'].filter(Boolean).join(' · ')))
  node.type='button'
  node.setAttribute('aria-pressed',item.id===traceList.selectedId ? 'true' : 'false')
  node.onclick=()=>{ void selectTrace(item.id) }
  return node
}
function traceDetailPane(span) {
  if (!span) return emptyView('选择一个节点','点击左侧调用树中的节点查看请求消息体、响应和错误。')
  const meta=[
    ['类型',span.kind],
    ['状态',traceStatusLabel(span.status)],
    ['耗时',traceDuration(span.durationMs) || '—'],
    ['开始',tempoDateTime(span.startedAt)],
    ['结束',span.endedAt ? tempoDateTime(span.endedAt) : '—'],
    ['Span ID',span.id],
    ['Parent ID',span.parentId || '根节点']
  ].filter(row=>row[1])
  function field(label,value) {
    const pre=element('pre','trace-json',traceJsonText(value))
    return element('section','trace-field',element('h4','',label),pre)
  }
  return element('div','trace-detail-content',
    element('h3','trace-detail-title',span.name),
    element('dl','trace-meta',...meta.flatMap(([key,value])=>[
      element('dt','',key),element('dd','',value)
    ])),
    field('请求消息体',span.input),
    span.error ? element('section','trace-field',element('h4','','错误'),element('pre','trace-json trace-error-text',span.error)) : null,
    field('响应',span.output),
    field('元数据',span.metadata)
  )
}
const TRACE_LOOP_KINDS=new Set(['generation','tool','step'])
function traceTurnLoop(detail) {
  const spans=detail?.spans || []
  const root=spans.find(span=>!span.parentId)
  if(!root) return null
  const children=spans.filter(span=>span.parentId===root.id && TRACE_LOOP_KINDS.has(span.kind))
  if(!children.length) return null
  const start=Math.min(...[Date.parse(root.startedAt),...children.map(span=>Date.parse(span.startedAt))].filter(Number.isFinite))
  const running=root.status==='running' || children.some(span=>span.status==='running')
  const endCandidates=[Date.parse(root.endedAt),...children.map(span=>span.endedAt?Date.parse(span.endedAt):NaN)].filter(Number.isFinite)
  const ended=running?null:(endCandidates.length?Math.max(...endCandidates):null)
  const status=root.status==='error' || children.some(span=>span.status==='error')?'error':running?'running':'ok'
  const metadata=root.metadata && typeof root.metadata==='object' && !Array.isArray(root.metadata)?root.metadata:{}
  return {
    id:'loop:'+root.id,traceId:root.traceId,parentId:root.id,name:'ReAct Loop',kind:'loop',status,
    startedAt:Number.isFinite(start)?new Date(start).toISOString():root.startedAt,
    endedAt:ended!==null?new Date(ended).toISOString():null,
    durationMs:ended!==null && Number.isFinite(start)?Math.max(0,ended-start):null,
    input:root.input,
    output:{turn:root.output,steps:children.map(child=>({
      name:child.name,kind:child.kind,status:child.status,durationMs:child.durationMs,input:child.input,output:child.output,error:child.error
    }))},
    error:children.find(child=>child.status==='error')?.error || null,
    metadata:{...metadata,reactLoop:true,childCount:children.length,
      stepCount:children.filter(child=>child.kind==='step').length,
      generationCount:children.filter(child=>child.kind==='generation').length,
      toolCount:children.filter(child=>child.kind==='tool').length},
    sequence:root.sequence
  }
}
function traceChildrenByParent(detail,root,loop) {
  const childrenByParent=new Map()
  for(const span of detail.spans){
    const parent=span.parentId || ''
    if(!childrenByParent.has(parent))childrenByParent.set(parent,[])
    childrenByParent.get(parent).push(span)
  }
  if(loop){
    const direct=childrenByParent.get(root.id) || []
    const loopChildren=direct.filter(span=>TRACE_LOOP_KINDS.has(span.kind))
    const rest=direct.filter(span=>!TRACE_LOOP_KINDS.has(span.kind))
    const first=direct.findIndex(span=>TRACE_LOOP_KINDS.has(span.kind))
    const ordered=[...rest]
    ordered.splice(Math.max(0,Math.min(first,ordered.length)),0,loop)
    childrenByParent.set(root.id,ordered)
    childrenByParent.set(loop.id,loopChildren)
  }
  return childrenByParent
}
function traceTreeNode(span, childrenByParent, depth) {
  const children=childrenByParent.get(span.id) || []
  const row=element('div','trace-node-row'+(span.id===traceSelectedSpan?' selected':'')+(span.status==='error'?' error':''))
  row.style.paddingLeft=(depth*16+4)+'px'
  const toggle=document.createElement('button')
  toggle.type='button'
  toggle.className='trace-toggle'+(traceExpanded.has(span.id)?' open':'')
  toggle.disabled=!children.length
  if(children.length){
    toggle.setAttribute('aria-label',traceExpanded.has(span.id)?'折叠节点':'展开节点')
    toggle.append(icon('right'))
    toggle.onclick=()=>{
      if(traceExpanded.has(span.id)) traceExpanded.delete(span.id)
      else traceExpanded.add(span.id)
      rerenderTracePanel()
    }
  }
  const label=element('button','trace-label',
    element('span','trace-dot '+span.status),
    element('span','trace-name',span.name),
    element('span','trace-duration',traceDuration(span.durationMs)))
  label.type='button'
  label.setAttribute('aria-label',`${span.name}，${traceStatusLabel(span.status)}`)
  label.onclick=()=>{ traceSelectedSpan=span.id; rerenderTracePanel() }
  row.append(toggle,label)
  const node=element('div','trace-node'+(span.kind==='loop'?' loop':''),row)
  node.dataset.kind=span.kind
  if(children.length && traceExpanded.has(span.id))
    for(const child of children) node.append(traceTreeNode(child,childrenByParent,depth+1))
  return node
}
function tracePanelView() {
  const error=traceList.error ? element('p','trace-error',traceList.error) : null
  const events=[...state.trace].reverse()
  const eventSection=element('section','trace-events',
    element('h3','trace-heading','事件记录'),
    ...(events.length ? events.map(traceRow) : [element('div','trace-message','暂无事件记录。')]))
  if(!traceList.loaded) return element('div','trace-panel',element('div','trace-message','正在读取执行记录…'))
  if(!traceList.items.length) return element('div','trace-panel',
    element('section','trace-turns',error,element('h3','trace-heading','用户消息'),
      emptyView('暂无调用记录','提交发言或运行助手后，会在这里按用户消息列出调用。')),
    element('section','trace-tree',element('h3','trace-heading','调用树'),
      emptyView('暂无调用树','提交发言或连接语音后，模型、工具和语音链路会显示在这里。')),
    element('section','trace-request',element('div','trace-right',eventSection)))
  const rootList=element('div','trace-root-list',...traceList.items.map(traceRootButton))
  const turns=element('section','trace-turns',error,
    element('h3','trace-heading','用户消息'),rootList)
  const tree=element('section','trace-tree',element('h3','trace-heading','调用树'))
  const request=element('section','trace-request')
  const right=element('div','trace-right')
  request.append(right)
  const detail=traceList.detail
  if(detail){
    const root=detail.spans.find(span=>!span.parentId) || detail.spans[0]
    const loop=traceTurnLoop(detail)
    const childrenByParent=traceChildrenByParent(detail,root,loop)
    if(root) tree.append(traceTreeNode(root,childrenByParent,0))
    const selected=detail.spans.find(span=>span.id===traceSelectedSpan)
      || (loop && loop.id===traceSelectedSpan ? loop : null)
      || loop || detail.trace
    right.append(traceDetailPane(selected),eventSection)
    return element('div','trace-panel',turns,tree,request)
  }
  tree.append(element('div','trace-message','正在读取调用树…'))
  right.append(element('div','trace-message','正在读取节点详情…'),eventSection)
  return element('div','trace-panel',turns,tree,request)
}
function rerenderTracePanel() {
  rendered.delete('panel')
  if(panel?.kind==='trace') renderPanel()
}
function scheduleTraceRefresh() {
  clearTimeout(traceRefreshTimer)
  traceRefreshTimer=setTimeout(()=>{ void refreshTraces() },250)
}
async function refreshTraces(selectId) {
  const seq=++traceFetchSeq
  traceList.loading=true
  if(selectId) traceList.selectedId=selectId
  try {
    const data=await request('/api/traces?limit=50')
    if(seq!==traceFetchSeq)return
    const items=Array.isArray(data.traces) ? data.traces : []
    let selectedId=traceList.selectedId
    if(!selectedId || !items.some(item=>item.id===selectedId)) selectedId=items[0]?.id || null
    const detail=selectedId ? await request('/api/traces/'+encodeURIComponent(selectedId)) : null
    if(seq!==traceFetchSeq)return
    const previousId=traceList.detail?.trace?.id
    traceList.items=items
    traceList.revision=data.revision || ''
    traceList.selectedId=selectedId
    traceList.detail=detail
    traceList.error=''
    traceList.loaded=true
    if(!detail){traceSelectedSpan=null;traceExpanded=new Set()}
    else {
      const loop=traceTurnLoop(detail)
      if(previousId!==detail.trace.id){
        traceSelectedSpan=loop?.id || detail.trace.id
        traceExpanded=new Set([...detail.spans.map(span=>span.id),...(loop?[loop.id]:[])])
      } else if(!detail.spans.some(span=>span.id===traceSelectedSpan) && loop?.id!==traceSelectedSpan){
        traceSelectedSpan=loop?.id || detail.trace.id
      }
    }
  } catch(error) {
    if(seq!==traceFetchSeq)return
    traceList.error=error.message
    traceList.loaded=true
  } finally {
    if(seq===traceFetchSeq){
      traceList.loading=false
      rerenderTracePanel()
    }
  }
}
async function selectTrace(id) {
  traceList.selectedId=id
  traceList.detail=null
  traceSelectedSpan=null
  rerenderTracePanel()
  await refreshTraces(id)
}

const panelInfo={mail:['模拟邮箱','inbox'],calendar:['日历','calendar'],memory:['用户记忆','memory'],trace:['执行记录','activity'],history:['历史草稿','history'],providers:['供应商','sliders']}
function openPanel(kind,id) {
  panel={kind,id}
  rendered.delete('panel')
  editingMemory=null
  confirmingForget=null
  if(kind==='calendar'){tempoEditing=null;tempoSearch=null}
  if(kind==='history'){historyFile=null;void refreshHistoryFiles()}
  if(kind==='trace')void refreshTraces()
  dialog.classList.toggle('trace-dialog',kind==='trace')
  renderPanel()
  if (!dialog.open) dialog.showModal()
  if(kind==='calendar'||kind==='providers')void refreshTempo(true,false)
}
function renderPanel() {
  if (!panel) return
  const {kind,id}=panel
  const content=$('dialog-content')
  const source=kind==='history' ? historyFiles : {mail:state.sent,calendar:state.calendarEvents,memory:state.memories,trace:state.trace}[kind]
  const historyToken=kind==='history' ? [historyError,historyFile?.file?.path,historyFile?.file?.modifiedAt] : null
  const traceToken=kind==='trace' ? [traceList.loaded,traceList.loading,traceList.error,traceList.selectedId,traceList.detail?.trace?.id,traceList.detail?.trace?.status,traceList.detail?.spans?.length,traceSelectedSpan,[...traceExpanded].sort()] : null
  if (!changed('panel',[kind,id,source,historyToken,traceToken,kind==='mail' && state.sendPermission,kind==='trace' && state.mockNextFailure,kind==='calendar' && [tempo,tempoSearch,tempoEditing],editingMemory,confirmingForget])) return
  if (kind==='memory' && editingMemory && content.querySelector('[data-editing]')?.dataset.editing===editingMemory) return
  $('dialog-title').textContent=panelInfo[kind][0]
  $('dialog-icon').replaceChildren(icon(panelInfo[kind][1]))
  if (kind==='mail') {
    const enabled=state.sendPermission?.enabled===true
    const permission=element('section','send-permission',
      element('div','task-line',element('h3','','模拟邮件免重复确认'),element('span','task-status'+(enabled?' good':''),enabled?'已启用':'未启用')),
      element('p','meta',enabled ? '只有你明确要求发送时，时伴才会投递到模拟邮箱。'
        : '要启用，可对当前邮件说或输入“确认发送，后续不需要二次确认”。许可仅适用于明确要求投递的模拟邮件。'))
    if (enabled) permission.append(button('撤销免重复确认','secondary small',()=>act('revokeSendPermission')))
    const entries=[...source].reverse().map(item=>mailEntry(item))
    keepDetails(content,[permission,...(entries.length ? entries : [emptyView('模拟邮箱里还没有邮件','完成投递后，可以在这里查看邮件和回执。')])])
  } else if (kind==='calendar') {
    content.replaceChildren(tempoCalendarPanel())
  } else if (kind==='providers') {
    content.replaceChildren(tempoProviderPanel())
  } else if (kind==='history') {
    const refresh=button('刷新工作区','secondary small',()=>{historyFile=null;void refreshHistoryFiles()})
    if (historyFile) {
      const file=historyFile.file
      const info=[file.path,tempoDateTime(file.modifiedAt),file.size>=1024 ? Math.ceil(file.size/1024)+' KB' : file.size+' B'].filter(Boolean).join(' · ')
      const preview=historyFile.text!==null
        ? element('pre','file-preview',historyFile.text)
        : element('p','meta',historyFile.message || '这个文件没有可预览的文本。')
      content.replaceChildren(
        element('div','action-row',button('返回工作区文档','secondary small',()=>{historyFile=null;rendered.delete('panel');renderPanel()}),refresh),
        element('h3','',file.name),
        element('p','meta',info),
        ...(historyFile.truncated ? [element('p','meta','文件较大，这里只显示前面的内容。')] : []),
        preview
      )
    } else {
      const rows=source.items.map(item=>workspaceFileRow(item,()=>void openHistoryFile(item.path)))
      content.replaceChildren(
        element('div','action-row',refresh,element('span','meta',source.root ? '来自用户工作区' : '') ),
        ...(historyError ? [element('p','meta',historyError)] : rows),
        ...(source.truncated ? [element('p','meta','文档较多，仅显示前 1000 个。')] : []),
        ...(!source.items.length && !historyError ? [emptyView('没有工作区文档','当前用户工作区没有可展示的文本或文档文件。')] : [])
      )
    }
  } else if (kind==='trace') {
    const armed=state.mockNextFailure===true
    const fail=button(armed ? '取消模拟失败' : '模拟下次发送失败','secondary small',async()=>{
      fail.disabled=true
      if (await act(armed ? 'clearSimulatedFailure' : 'simulateFailure')) notice(armed ? '已取消模拟发送失败。' : '已设置下一次模拟发送失败。')
      fail.disabled=false
    })
    const controls=element('div','trace-controls',element('span','meta',armed ? '已预设故障：模拟邮箱将拒绝下一次投递。' : '下一次模拟邮箱投递未预设拒绝。'),fail)
    content.replaceChildren(controls,tracePanelView())
  } else {
    const rows=[...source].reverse().map(item=>{
      if (item.id===editingMemory) {
        const editor=element('textarea','memory-editor')
        editor.value=item.text
        editor.setAttribute('aria-label','更正记忆内容')
        const row=element('div','entry-card',element('h3','','更正记忆'),editor,
          element('div','action-row',button('保存','primary small',async()=>{
            const text=editor.value.trim()
            if (!text) { editor.focus(); return }
            if (await act('editMemory',{memoryId:item.id,text})) { editingMemory=null; renderPanel() }
          }),button('取消','secondary small',()=>{editingMemory=null;renderPanel()})))
        row.dataset.editing=item.id
        return row
      }
      if (item.id===confirmingForget) return element('div','entry-card',element('h3','','忘记这条记忆？'),element('p','',item.text),
        element('div','action-row',button('确认忘记','primary small',async()=>{
          if (await act('forget',{memoryId:item.id})) { confirmingForget=null; renderPanel() }
        }),button('保留','secondary small',()=>{confirmingForget=null;renderPanel()})))
      return memoryEntry(item,()=>{editingMemory=item.id;confirmingForget=null;renderPanel();content.querySelector('textarea')?.focus()},
        ()=>{confirmingForget=item.id;editingMemory=null;renderPanel()})
    })
    content.replaceChildren(...(rows.length ? rows : [emptyView('还没有已确认的记忆','澄清过的选择和长期偏好会显示在这里。')]))
  }
}
for (const btn of document.querySelectorAll('[data-panel]')) btn.onclick=()=>openPanel(btn.dataset.panel)
const draftView=bindDraftView({dialog,request,readAloud:doc=>readDraftAloud(doc),stopSpeaking:stopSpeech,act,refreshButtons:renderGuard,
  onOpen:()=>{selectedDocument={};panel=null;editingMemory=null;confirmingForget=null},
  onShown:({taskId,revision})=>chooseDocument({taskId,revision})})
function closeDialog() {
  if (!draftView.close()) dialog.close()
}
$('close-dialog').onclick=closeDialog
dialog.addEventListener('cancel',event=>{
  if (draftView.close()) event.preventDefault()
})
dialog.addEventListener('close',()=>{
  dialog.classList.remove('trace-dialog')
  if (!dialog.open) { panel=null;editingMemory=null;confirmingForget=null }
})
dialog.addEventListener('click',e=>{
  if (e.target!==dialog) return
  const r=dialog.getBoundingClientRect()
  if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) closeDialog()
})
void refresh().catch(err=>notice(err.message))
void refreshTempo(false,true)
void refreshHistoryFiles()
setInterval(()=>{
  const active=document.activeElement
  const editing=dialog.open && active && dialog.contains(active) && ['INPUT','TEXTAREA','SELECT'].includes(active.tagName)
  if(online && !document.hidden && !editing)void refreshTempo(true,true)
},10000)
function renderFn(){
  const hint=$('fn-hint')
  hint.textContent=fnHeld?'Fn · 松开挂断':fnMode==='permission'?'Fn · 需要系统权限':'按住 Fn 说话'
  $('fn-enable').hidden=!['permission','unavailable'].includes(fnMode)
  $('voice-connect').disabled=connecting || !online || !hotkeySession
  hint.title=fnMode==='permission'?'要优先响应系统 Fn，请在 macOS「隐私与安全性 → 辅助功能」中允许启动时伴的应用，然后重新打开工作台。':fnMode==='native'?'按住 Fn 开始听写，松开后挂断并校对。':'按住 Fn 开始听写，松开后挂断并校对。需要浏览器能接收到此键。'
}
$('fn-enable').onclick=async()=>{
  try{
    await request('/api/hotkey/enable',{})
    notice('请在 macOS 系统设置中允许时伴的辅助功能访问，随后再点一次“启用系统 Fn”。')
  }catch(e){notice(e.message)}
}
const fn=bindFnHotkey(window,{
  available:()=>online && Boolean(hotkeySession) && !leaving,
  focus:()=>{void request('/api/hotkey/focus',{}).catch(()=>{})},
  press:(phase,sequence)=>{void request('/api/hotkey/press',{session:hotkeySession,phase,sequence}).catch(err=>notice(err.message))},
  status:mode=>{fnMode=mode;renderFn()},
  toggle:phase=>{
    if(phase==='up'){endFnCapture();return}
    if(phase!=='down' || fnHeld)return
    if(!connected && navigator.userActivation?.hasBeenActive===false){
      if(dialog.open){
        notice('首次拾音需要激活工作台。请按 Esc 关闭面板，再用 Tab 选择“连接语音”，按 Enter 连接。')
        return
      }
      $('voice-connect').focus()
      notice('首次拾音需要激活工作台。请在本页按 Enter 连接语音，并允许浏览器使用麦克风。')
      return
    }
    fnHeld=true
    stopSpeech()
    renderFn()
    void unlockSpeech()
    if(connected || connecting)voice.holdCapture()
    else void startCapture(true)
  }
})
const events=new EventSource('/api/events?fn=1&clientId='+encodeURIComponent(clientId))
events.addEventListener('hotkey-session',event=>{hotkeySession=event.data;renderFn()})
events.addEventListener('hotkey-status',event=>fn.update(event.data))
renderFn()
events.addEventListener('hotkey-toggle',event=>fn.dispatch(event.data))
events.addEventListener('open',()=>{if(document.hasFocus())void request('/api/hotkey/focus',{}).catch(()=>{})})
let resuming=true
events.addEventListener('state',event=>{
  let fresh
  try { fresh=JSON.parse(event.data) } catch { return }
  if (resuming) {
    replies.reset()
    resuming=false
    setOnline(true)
    void syncGuard(true)
  }
  applyState(fresh)
})
events.onerror=()=>{
  resuming=true
  fn.reset()
  hotkeySession=null
  setOnline(false)
  fnHeld=false
  connecting=false
  finalizingHolds.clear()
  releaseCapture()
  voice.disconnect()
  stopSpeech()
}
window.addEventListener('pagehide',()=>{
  leaving=true
  clearTimeout(expiryTimer)
  stopSpeech()
  fn.close()
  events.close()
  voice.disconnect()
  navigator.sendBeacon('/api/disconnect',new Blob([JSON.stringify({clientId,leaving:true})],{type:'application/json'}))
})
window.addEventListener('pageshow',event=>{ if (event.persisted) location.reload() })
