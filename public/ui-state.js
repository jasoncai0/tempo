export function isDraftSpeech(message) {
  return (message.kind==='draft.ready' || message.kind==='draft.read') && message.speech?.type==='documentBody'
}
function explicitRead(message) {
  return isDraftSpeech(message) && message.kind==='draft.read' && message.speech.explicit===true
}

export function speechIsCurrent(message, state) {
  const evidence = message.speechState || {}
  const records = [...state.tasks, ...(state.history || [])]
  if (isDraftSpeech(message)) {
    const ref=message.document
    if (ref?.type!=='draftVersion' || typeof ref.taskId!=='string' || !ref.taskId.trim() || !ref.taskId.isWellFormed() ||
        !Number.isSafeInteger(ref.revision) || ref.revision<1 ||
        (message.taskId!=null && message.taskId!==ref.taskId) || (message.revision!=null && message.revision!==ref.revision)) return false
    // A deliberate read addresses an immutable row, including an earlier revision.
    if (explicitRead(message)) return true
    if (!records.some(task=>task.id===ref.taskId && task.revision===ref.revision)) return false
  }
  const facts = evidence.tasks || []
  if (message.taskId && message.revision && !records.some(t=>t.id===message.taskId && t.revision===message.revision)) return false
  for (const fact of facts) {
    const live = records.find(t=>t.id===fact.id)
    if (!live || live.revision!==fact.revision) return false
    if (fact.status && live.status!==fact.status) return false
    if (fact.readCount!=null && live.readCount!==fact.readCount) return false
  }
  const cards = evidence.cardChoices || [evidence]
  for (const card of cards) {
    if (card.approvalId) {
      const approval = state.approvals?.find(a=>a.id===card.approvalId)
      if (!approval || Date.parse(approval.expiresAt)<=Date.now()) return false
    }
    if (card.questionId && !state.questions?.some(q=>q.id===card.questionId)) return false
  }
  return !message.questionId || Boolean(state.questions?.some(q=>q.id===message.questionId))
}

export function createReplyCursor() {
  let seen = new Set()
  let initialized = false
  return {
    reset() { initialized = false },
    read(state, canSpeak, autoPlay = true) {
      const replies = state.messages.filter(message => {
        if (!initialized || !canSpeak || seen.has(message.id)) return false
        if (message.role !== 'assistant' || message.speak === false || (!autoPlay && !explicitRead(message))) return false
        return speechIsCurrent(message,state)
      })
      seen = new Set(state.messages.map(message => message.id))
      initialized = true
      return replies
    }
  }
}

// Job cancellation covers the version GET, device activation and streaming playback.
export function createSpeechPlayer({play, stop, onPlaying = () => {}, onError = () => {}}) {
  let queue = []
  let active = null
  function cancelActive(reason, segmentId) {
    if (!active) return
    const job=active
    active=null
    job.controller.abort(reason)
    stop(segmentId)
  }
  function next() {
    if (active) return
    const job=queue.shift()
    if (!job) { onPlaying(false); return }
    active=job
    job.controller=new AbortController()
    job.signal=job.controller.signal
    onPlaying(true)
    void (async()=>{
      try { await play(job.message,job) }
      catch (error) { if (active===job) onError(error) }
      finally {
        if (active===job) { active=null; next() }
      }
    })()
  }
  function update(state, messages) {
    queue=queue.concat(messages.map(message=>({message}))).filter(job=>speechIsCurrent(job.message,state))
    if (active && !speechIsCurrent(active.message,state)) cancelActive('superseded')

    const jobs=active ? [active,...queue] : queue
    const previews=jobs.filter(job=>job.message.speechState?.approvalId).map(job=>job.message)
    function hasPreview({message}) {
      return isDraftSpeech(message) && !explicitRead(message) && previews.some(preview=>
        preview.taskId===message.document.taskId && preview.revision===message.document.revision)
    }
    if (previews.length) {
      queue=queue.filter(job=>!hasPreview(job))
      if (active && hasPreview(active)) cancelActive('superseded')
    }
    const drafts=[active,...queue].filter(job=>job && isDraftSpeech(job.message) && !explicitRead(job.message))
    if (new Set(drafts.map(job=>job.message.document.taskId)).size>1) {
      for (const job of drafts) job.announce=true
    }
    next()
  }
  return {
    update,
    playNow(state,message,opened) {
      if (!speechIsCurrent(message,state)) return
      queue=[{message,opened}]
      cancelActive('stopped')
      next()
    },
    stop(segmentId) { queue=[];cancelActive('stopped',segmentId);onPlaying(false) }
  }
}

export async function playDraftSpeech(message,job,{load,speak,trace,enable,latestRevision}) {
  const {taskId,revision}=message.document
  const source=job.opened ? 'panel' : explicitRead(message) ? 'explicit' : 'auto'
  const record=(type,reason)=>trace({type:'document.read.'+type,taskId,revision,source,at:Date.now(),
    ...(message.id && {messageId:message.id}),...(message.turnId && {turnId:message.turnId}),...(reason && {reason})})
  const interrupted=()=>record('interrupted',job.signal.reason)
  job.signal.addEventListener('abort',interrupted,{once:true})
  let phase='fetch'
  try {
    if (job.opened && enable) {
      phase='playback'
      await enable()
      job.signal.throwIfAborted()
      phase='fetch'
    }
    const doc=job.opened || await load(message.document,job.signal)
    job.signal.throwIfAborted()
    if (doc?.taskId!==taskId || doc.revision!==revision || !doc.body?.trim()) {
      throw Object.assign(Error('此版本正文暂不可用'),{status:404})
    }
    const older=source!=='auto' && Math.max(doc.latestRevision || revision,latestRevision?.(taskId) || revision)>revision
    const introduction=(older || job.announce) ? '给 '+(doc.recipient || '待确认收件人')+' 的 v'+revision+' 草稿。\n' : ''
    phase='playback'
    const complete=await speak(introduction+doc.body,()=>record('started'))
    if (job.signal.aborted) return
    if (!complete) throw Error('语音播报未能完成，请重试。')
    record('completed')
  } catch (error) {
    if (job.signal.aborted) return
    const missing=error.status===404 || error.status===410
    record('failed',missing ? 'missing' : phase)
    if (missing) throw Error('此版本正文暂不可用')
    throw error
  } finally { job.signal.removeEventListener('abort',interrupted) }
}

// The inbox retains this message object when an acknowledgement is lost.
// A retry can recover that acknowledgement without renewing the user's consent.
export function createVoiceSubmitter(currentEpoch,deliver) {
  const epochs = new WeakMap()
  return async message => {
    if (!epochs.has(message)) epochs.set(message,currentEpoch())
    const result=await deliver(message)
    return {epoch:epochs.get(message),...(result && typeof result==='object' ? result : {approvalId:result})}
  }
}

export function approvalAvailability(state, approvalId, localGuard, online) {
  const approval = state.approvals.find(item => item.id === approvalId)
  const task = approval && state.tasks.find(item => item.id === approval.taskId)
  if (!task || task.revision !== approval.revision || task.status !== 'awaiting_approval') return '这份预览已失效，请重新申请发送。'
  if (Date.parse(approval.expiresAt) <= Date.now()) return '这份预览已过期，请重新申请发送。'
  if (!online) return '等待重新连接工作台。'
  if (localGuard || state.guarded) return '请先完成或丢弃当前发言。'
  return ''
}
