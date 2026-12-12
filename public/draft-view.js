import {button, canConfirmDraft, documentLink, draftConfirmationButton, element, icon} from './ui-view.js'

function parseVersion(hash) {
  const match=/^#\/drafts\/([^/]+)\/versions\/([1-9]\d*)$/.exec(hash)
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null
  try { return {taskId:decodeURIComponent(match[1]),revision:Number(match[2])} }
  catch { return null }
}

export function bindDraftView({dialog,request,readAloud,stopSpeaking,onOpen,onShown,act,refreshButtons}) {
  const content=document.getElementById('dialog-content')
  const closeButton=document.getElementById('close-dialog')
  const chat=document.getElementById('chat-feed')
  let active=null
  let state

  function updateConfirmation(view) {
    if (!view.controls) return
    const task=state?.tasks.find(t=>t.id===view.taskId)
    const version=state?.sendPermission?.version ?? 0
    const receipt={submitting:'正在提交到模拟邮箱',verifying:'正在核实投递结果',sent:'已发送到模拟邮箱',failed:'发送失败'}
    view.status.textContent=task?.revision===view.revision ? receipt[task.status] || '' : ''
    if (canConfirmDraft(task,view.revision) && view.doc.latestRevision===view.revision) {
      if (view.confirm && view.permissionVersion===version) return
      view.confirm?.remove()
      view.confirm=draftConfirmationButton(task,act,state.sendPermission)
      view.permissionVersion=version
      view.controls.prepend(view.confirm)
      refreshButtons()
    } else {
      view.confirm?.remove()
      view.confirm=null
    }
  }

  function navigation() {
    const entry=history.state?.vikiDraft
    return entry?.hash===location.hash ? entry : null
  }
  function trace(view,type,reason) {
    const {taskId,revision,messageId,source}=view
    void request('/api/trace',{type,at:Date.now(),taskId,revision,messageId,source,reason}).catch(()=>{})
  }
  function updateLatest(view,revision) {
    if (!view.doc || !Number.isSafeInteger(revision) || revision<=view.revision || revision<=view.shownLatest) return
    view.doc.latestRevision=revision
    view.shownLatest=revision
    view.latest.replaceChildren(documentLink(view.taskId,revision,'查看最新版'),element('span','meta','v'+revision))
  }
  async function load(view) {
    const {taskId,revision}=view
    try {
      const {document:doc}=await request('/api/drafts/'+encodeURIComponent(taskId)+'/versions/'+revision)
      if (active!==view || view.closing || location.hash!==view.hash) return
      if (doc?.taskId!==taskId || doc.revision!==revision || typeof doc.body!=='string' || !doc.body.trim()) {
        throw Object.assign(Error('此版本正文暂不可用'),{status:404})
      }
      view.doc=doc
      view.latest=element('div','draft-latest')
      const read=button('朗读此版本','secondary small',()=>readAloud({...doc,messageId:view.messageId}),'volume')
      const stop=button('停止朗读','quiet-button small',stopSpeaking,'stop')
      stop.id='stop-document-speaking'
      stop.hidden=document.getElementById('stop-speaking').hidden
      updateLatest(view,Math.max(doc.latestRevision || revision,view.knownLatest || revision))
      view.status=element('span','meta')
      view.status.setAttribute('role','status')
      view.controls=element('div','action-row',read,stop,view.latest,view.status)
      content.replaceChildren(element('article','entry-card draft-document',
        element('h3','',doc.subject),element('p','meta','收件人：',[doc.recipient,doc.recipientEmail].filter(Boolean).join(' · ') || '待补充'),
        element('div','mail-body',doc.body),view.controls))
      updateConfirmation(view)
      onShown(doc)
      trace(view,'document.opened')
    } catch (error) {
      if (active!==view || view.closing || location.hash!==view.hash) return
      content.replaceChildren(element('p','',error.status===404 ? '此版本正文暂不可用' : error.message))
      trace(view,'document.read.failed',error.status===404 ? 'missing' : 'fetch')
    }
  }
  function syncRoute() {
    const hash=location.hash
    if (active?.hash===hash) return
    if (!hash.startsWith('#/drafts/')) {
      if (!active) return
      const previous=active
      active=null
      dialog.close()
      const origin=[...chat.querySelectorAll('.draft-link')].find(link=>
        link.hash===previous.originHash && (!previous.originId || link.dataset.messageId===previous.originId))
      const target=origin || chat
      target.focus({preventScroll:true})
      return
    }
    const ref=parseVersion(hash)
    const entry=navigation()
    const view={...ref,hash,messageId:entry?.messageId,source:entry?.source || 'deeplink',
      originHash:entry?.originHash || hash,originId:entry?.originId,shownLatest:0}
    active=view
    onOpen()
    document.getElementById('dialog-title').textContent=ref ? '草稿版本 v'+ref.revision : '草稿版本'
    document.getElementById('dialog-icon').replaceChildren(icon('file'))
    const status=element('p','',ref ? '正在读取此版本…' : '此版本正文暂不可用')
    status.setAttribute('role','status')
    content.replaceChildren(status)
    if (!dialog.open) dialog.showModal()
    closeButton.focus({preventScroll:true})
    if (ref) void load(view)
  }
  // Keep the href real so copying, opening in a new tab and browser history keep the version.
  document.addEventListener('click',event=>{
    const link=event.target.closest?.('a.draft-link')
    if (!link || event.defaultPrevented || event.button!==0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (location.hash===link.hash) return
    const previous=navigation()
    const fromChat=chat.contains(link)
    const entry={hash:link.hash,source:fromChat ? 'link' : 'panel',messageId:link.dataset.messageId,
      originHash:fromChat ? link.hash : previous?.originHash,originId:fromChat ? link.dataset.messageId : previous?.originId,
      depth:fromChat ? 1 : previous?.depth ? previous.depth+1 : 0}
    history.pushState({vikiDraft:entry},'',link.href)
    syncRoute()
  })
  window.addEventListener('hashchange',syncRoute)
  syncRoute()
  return {
    close() {
      if (!active) return false
      if (active.closing) return true
      active.closing=true
      const depth=navigation()?.depth
      if (depth) history.go(-depth)
      else {
        history.replaceState(null,'',location.pathname+location.search)
        syncRoute()
      }
      return true
    },
    get isOpen() { return Boolean(active) },
    update(snapshot) {
      state=snapshot
      if (!active?.taskId) return
      for (const message of state.messages) {
        const ref=message.document
        if (message.kind!=='draft.ready' || message.presentationVersion!==1 || ref?.type!=='draftVersion' ||
            ref.taskId!==active.taskId || !Number.isSafeInteger(ref.revision)) continue
        active.knownLatest=Math.max(active.knownLatest || active.revision,ref.revision)
      }
      updateLatest(active,active.knownLatest)
      updateConfirmation(active)
    }
  }
}
