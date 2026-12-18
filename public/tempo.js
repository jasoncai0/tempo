const $ = selector => document.querySelector(selector)
const chatLog = $('#chat-log')
const assistantInput = $('#assistant-input')
const voiceBtn = $('#voice-btn')
const voiceNote = $('#voice-note')
const toast = $('#toast')

const state = {tasks: [], documents: [], notifications: [], providers: [], serverTime: ''}
const knownNotifications = new Set()
let firstState = true
let refreshing = false
let chatHistory = []
let speechCache = new Map()
let speechId = 0
let recorder = null
let recording = false
let recordingChunks = []

const capabilityLabels = {llm: '语言模型', embedding: '向量', stt: '语音识别', tts: '语音合成'}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]))
}
function fmt(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return date.toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).replace(/\//g, '-')
}
function toShanghaiInput(iso) {
  if (!iso) return ''
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(iso)).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`
}
function shanghaiInputToIso(value) {
  if (!value) return undefined
  return new Date(`${value}:00+08:00`).toISOString()
}
function providerAvailable(capability) {
  return state.providers.some(provider => provider.capability === capability && provider.available)
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {...(options.body ? {'content-type': 'application/json'} : {}), ...(options.headers || {})}
  })
  let data = {}
  try { data = await response.json() } catch { /* empty body */ }
  if (!response.ok) {
    const error = new Error(data.error || `请求失败（${response.status}）`)
    error.status = response.status
    error.data = data
    throw error
  }
  return data
}

async function refresh() {
  if (refreshing) return
  refreshing = true
  try {
    const data = await api('/api/tempo/state')
    state.tasks = data.tasks || []
    state.documents = data.documents || []
    state.notifications = data.notifications || []
    state.providers = data.providers || []
    state.serverTime = data.serverTime || ''
    renderAll()
    handleNotifications()
  } catch (error) {
    showToast(`刷新失败：${error.message}`)
  } finally {
    refreshing = false
  }
}

function renderAll() {
  renderProviders()
  renderTasks()
  renderCalendar()
  renderDocuments()
  renderNotifications()
  updateVoiceControls()
}

function renderProviders() {
  const element = $('#provider-summary')
  element.innerHTML = state.providers.map(provider => {
    const label = capabilityLabels[provider.capability] || provider.capability
    return `<span class="provider-chip ${provider.available ? 'ok' : 'off'}" title="${esc(provider.reason || provider.model || '')}">${esc(label)} · ${esc(provider.id)}${provider.available ? '' : '（未配置）'}</span>`
  }).join('')
}

function renderTasks() {
  const element = $('#task-list')
  const tasks = state.tasks.filter(task => task.status !== 'cancelled')
  if (!tasks.length) {
    element.innerHTML = '<li class="hint">还没有任务。可以在对话里说，或者用上面的表单添加。</li>'
    return
  }
  element.innerHTML = tasks.map(task => {
    const calendar = task.calendar ? `<span class="badge calendar">日程</span>` : ''
    const high = task.priority >= 4 ? '<span class="badge high">高优先级</span>' : ''
    const done = task.status === 'done' ? '<span class="badge done">已完成</span>' : ''
    const when = task.calendar
      ? `日程 ${fmt(task.calendar.startAt)}–${fmt(task.calendar.endAt)}${task.calendar.location ? ' · ' + esc(task.calendar.location) : ''}`
      : task.dueAt ? `截止 ${fmt(task.dueAt)}` : ''
    const reminder = task.reminders?.length ? ` · ${task.reminders.length} 条提醒` : ''
    return `<li class="card ${task.status === 'done' ? 'done' : ''}">
      <div class="card-title"><span>${esc(task.title)}</span><span>${calendar}${high}${done}</span></div>
      <div class="card-meta">${esc(when)}${task.priority !== undefined ? ` · 优先级 ${esc(task.priority)}` : ''}${esc(reminder)}</div>
      ${task.description ? `<div class="card-desc">${esc(task.description)}</div>` : ''}
      <div class="card-actions">
        ${task.status === 'open' ? `<button type="button" class="small" data-action="complete-task" data-id="${esc(task.id)}" data-revision="${esc(task.revision)}">完成</button>` : ''}
        <button type="button" class="small danger" data-action="delete-task" data-id="${esc(task.id)}" data-revision="${esc(task.revision)}">删除</button>
      </div>
    </li>`
  }).join('')
}

function renderCalendar() {
  const element = $('#calendar-list')
  const events = state.tasks.filter(task => task.kind === 'calendar_event' && task.calendar && task.status !== 'cancelled')
    .sort((a, b) => String(a.calendar.startAt).localeCompare(String(b.calendar.startAt)))
  if (!events.length) {
    element.innerHTML = '<li class="hint">还没有日程。</li>'
    return
  }
  element.innerHTML = events.map(task => `<li class="card ${task.status === 'done' ? 'done' : ''}">
    <div class="card-title"><span>${esc(task.title)}</span>${task.status === 'done' ? '<span class="badge done">已完成</span>' : ''}</div>
    <div class="card-meta">${fmt(task.calendar.startAt)}–${fmt(task.calendar.endAt)}${task.calendar.location ? ' · ' + esc(task.calendar.location) : ''}</div>
    ${task.description ? `<div class="card-desc">${esc(task.description)}</div>` : ''}
    <div class="card-actions">
      ${task.status === 'open' ? `<button type="button" class="small" data-action="complete-task" data-id="${esc(task.id)}" data-revision="${esc(task.revision)}">完成</button>` : ''}
      <button type="button" class="small danger" data-action="delete-task" data-id="${esc(task.id)}" data-revision="${esc(task.revision)}">删除</button>
    </div>
  </li>`).join('')
}

function renderDocuments() {
  const element = $('#doc-list')
  if (!state.documents.length) {
    element.innerHTML = '<li class="hint">还没有文档。上传后会被切块并写入本地向量库。</li>'
    return
  }
  element.innerHTML = state.documents.map(doc => `<li class="card">
    <div class="card-title"><span>${esc(doc.name)}</span><span class="badge">${esc(doc.format || 'doc')}</span></div>
    <div class="card-meta">${doc.chunkCount ?? 0} 个分块 · ${Math.ceil((doc.sizeBytes || 0) / 1024)} KB · ${fmt(doc.createdAt)}</div>
    <div class="card-actions"><button type="button" class="small danger" data-action="delete-document" data-id="${esc(doc.id)}">删除</button></div>
  </li>`).join('')
}

function renderNotifications() {
  const element = $('#notification-list')
  if (!state.notifications.length) {
    element.innerHTML = '<li class="hint">还没有提醒通知。</li>'
    return
  }
  element.innerHTML = state.notifications.map(item => `<li class="card ${item.readAt ? '' : 'unread'}">
    <div class="card-title"><span>${esc(item.title || '提醒')}</span>${item.readAt ? '<span class="badge">已读</span>' : '<span class="badge high">未读</span>'}</div>
    <div class="card-desc">${esc(item.body || '')}</div>
    <div class="card-meta">${fmt(item.createdAt)}</div>
    ${item.readAt ? '' : `<div class="card-actions"><button type="button" class="small ghost" data-action="read-notification" data-id="${esc(item.id)}">标记已读</button></div>`}
  </li>`).join('')
}

function updateVoiceControls() {
  const stt = state.providers.find(provider => provider.capability === 'stt')
  const available = Boolean(stt?.available)
  if (!recording) {
    voiceBtn.disabled = !available
    voiceBtn.title = available ? '使用语音识别填写输入框' : (stt?.reason || '未配置语音识别')
    voiceBtn.textContent = '语音输入（可选）'
  }
  voiceNote.textContent = available ? '语音只是可选入口；识别结果会先放进输入框，核对后再发送。' : `语音入口未启用：${stt?.reason || '未配置语音识别'}` 
}

function addMessage(role, message, extras = {}) {
  const wrap = document.createElement('div')
  wrap.className = `message ${role}`
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.textContent = message
  wrap.appendChild(bubble)
  if (role === 'assistant') {
    const meta = document.createElement('div')
    meta.className = 'meta'
    meta.textContent = extras.tools?.length ? `已调用 ${extras.tools.length} 个工具` : '时伴'
    wrap.appendChild(meta)
    if (providerAvailable('tts')) {
      const id = `speech-${++speechId}`
      speechCache.set(id, message)
      const speak = document.createElement('button')
      speak.type = 'button'
      speak.className = 'small secondary speak'
      speak.textContent = '朗读'
      speak.dataset.action = 'speak'
      speak.dataset.speechId = id
      wrap.appendChild(speak)
    }
  }
  chatLog.appendChild(wrap)
  chatLog.scrollTop = chatLog.scrollHeight
}

function showToast(message, notificationId) {
  toast.textContent = message
  if (notificationId) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '标记已读'
    button.addEventListener('click', () => markNotificationRead(notificationId))
    toast.appendChild(button)
  }
  toast.hidden = false
  clearTimeout(showToast.timer)
  showToast.timer = setTimeout(() => { toast.hidden = true }, 8000)
}

function handleNotifications() {
  const unread = state.notifications.filter(item => !item.readAt)
  const fresh = unread.filter(item => !knownNotifications.has(item.id))
  const show = firstState ? unread.slice(0, 1) : fresh.slice(0, 2)
  firstState = false
  for (const item of show) {
    showToast(`${item.title || '提醒'}：${item.body || ''}`, item.id)
  }
  for (const item of state.notifications) knownNotifications.add(item.id)
}

async function markNotificationRead(id) {
  try {
    await api(`/api/tempo/notifications/${encodeURIComponent(id)}/read`, {method: 'POST'})
    await refresh()
  } catch (error) { showToast(error.message) }
}

async function speak(id) {
  const text = speechCache.get(id)
  if (!text) return
  try {
    const result = await api('/api/tempo/voice/speech', {method: 'POST', body: JSON.stringify({text})})
    const audio = new Audio(`data:${result.mimeType};base64,${result.audioBase64}`)
    await audio.play()
  } catch (error) { showToast(`朗读不可用：${error.message}`) }
}

$('#assistant-form').addEventListener('submit', async event => {
  event.preventDefault()
  const message = assistantInput.value.trim()
  if (!message) return
  assistantInput.disabled = true
  $('#assistant-send').disabled = true
  addMessage('user', message)
  const history = chatHistory.slice(-20)
  chatHistory.push({role: 'user', content: message})
  assistantInput.value = ''
  try {
    const result = await api('/api/tempo/assistant', {method: 'POST', body: JSON.stringify({message, history})})
    addMessage('assistant', result.reply, {tools: result.toolCalls})
    chatHistory.push({role: 'assistant', content: result.reply})
    chatHistory = chatHistory.slice(-40)
    await refresh()
  } catch (error) {
    addMessage('error', error.message)
  } finally {
    assistantInput.disabled = false
    $('#assistant-send').disabled = false
    assistantInput.focus()
  }
})

assistantInput.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    $('#assistant-form').requestSubmit()
  }
})

$('#task-form').addEventListener('submit', async event => {
  event.preventDefault()
  const form = event.currentTarget
  const data = new FormData(form)
  const due = shanghaiInputToIso(data.get('dueAt'))
  try {
    await api('/api/tempo/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title: String(data.get('title') || '').trim(),
        description: String(data.get('description') || '').trim(),
        dueAt: due,
        priority: Number(data.get('priority'))
      })
    })
    form.reset()
    form.elements.priority.value = '3'
    await refresh()
  } catch (error) { showToast(error.message) }
})

$('#calendar-form').addEventListener('submit', async event => {
  event.preventDefault()
  const form = event.currentTarget
  const data = new FormData(form)
  const message = $('#calendar-msg')
  message.textContent = ''
  try {
    const result = await api('/api/tempo/calendar', {
      method: 'POST',
      body: JSON.stringify({
        title: String(data.get('title') || '').trim(),
        location: String(data.get('location') || '').trim(),
        startAt: shanghaiInputToIso(data.get('startAt')),
        endAt: shanghaiInputToIso(data.get('endAt'))
      })
    })
    form.reset()
    await refresh()
    message.textContent = `已添加：${result.event.title}`
  } catch (error) {
    if (error.status === 409) {
      message.textContent = `时间冲突：${error.message}`
      for (const slot of error.data.suggestions || []) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'small secondary'
        button.textContent = `${fmt(slot.startAt)}–${fmt(slot.endAt)}`
        button.addEventListener('click', () => {
          form.elements.startAt.value = toShanghaiInput(slot.startAt)
          form.elements.endAt.value = toShanghaiInput(slot.endAt)
          message.textContent = '已填入一个空闲时段，确认后再次提交。'
        })
        message.appendChild(document.createElement('br'))
        message.appendChild(button)
      }
    } else {
      message.textContent = error.message
    }
  }
})

$('#search-form').addEventListener('submit', async event => {
  event.preventDefault()
  const form = event.currentTarget
  const data = new FormData(form)
  const status = $('#search-status')
  const results = $('#search-results')
  status.textContent = '正在检索…'
  results.innerHTML = ''
  try {
    const query = new URLSearchParams({q: String(data.get('q') || ''), type: String(data.get('type') || 'all')})
    const result = await api(`/api/tempo/search?${query}`)
    status.textContent = result.mode === 'vector' ? '语义向量检索' : '关键词检索（语义检索降级）'
    const cards = []
    for (const hit of result.tasks || []) {
      cards.push(`<li class="card"><div class="card-title"><span>${esc(hit.task.title)}</span><span class="badge">任务</span></div>
        <div class="card-meta">${hit.task.calendar ? `日程 ${fmt(hit.task.calendar.startAt)}–${fmt(hit.task.calendar.endAt)}` : hit.task.dueAt ? `截止 ${fmt(hit.task.dueAt)}` : '无截止时间'} · 相关度 ${(hit.score * 100).toFixed(0)}%</div>
        <div class="snippet">${esc(hit.snippet)}</div></li>`)
    }
    for (const hit of result.documents || []) {
      cards.push(`<li class="card"><div class="card-title"><span>${esc(hit.document.name)}</span><span class="badge">文档</span></div>
        <div class="card-meta">相关度 ${(hit.score * 100).toFixed(0)}%</div>
        <div class="snippet">${esc(hit.snippet || '已找到相关文档')}</div></li>`)
    }
    results.innerHTML = cards.join('') || '<li class="hint">没有找到相关内容。</li>'
    if (result.degraded) status.textContent += ` · ${result.degraded}`
  } catch (error) {
    status.textContent = error.message
  }
})

$('#doc-form').addEventListener('submit', async event => {
  event.preventDefault()
  const input = $('#doc-file')
  const message = $('#doc-msg')
  const file = input.files?.[0]
  if (!file) return
  if (file.size > 10 * 1024 * 1024) {
    message.textContent = '文档不能超过 10 MB。'
    return
  }
  message.textContent = '正在上传并提取文字…'
  try {
    const contentBase64 = await fileToBase64(file)
    await api('/api/tempo/documents', {method: 'POST', body: JSON.stringify({name: file.name, mimeType: file.type, contentBase64})})
    input.value = ''
    message.textContent = '已上传，后台会切块并建立语义索引。'
    await refresh()
  } catch (error) { message.textContent = error.message }
})

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function toggleVoice() {
  if (recording && recorder) {
    recorder.stop()
    return
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    voiceNote.textContent = '当前浏览器不支持录音，请直接用文字输入。'
    return
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio: true})
    recordingChunks = []
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = event => { if (event.data.size) recordingChunks.push(event.data) }
    recorder.onstop = async () => {
      recording = false
      stream.getTracks().forEach(track => track.stop())
      updateVoiceControls()
      const blob = new Blob(recordingChunks, {type: recorder.mimeType || 'audio/webm'})
      if (!blob.size) { voiceNote.textContent = '没有录到声音。'; return }
      if (blob.size > 8 * 1024 * 1024) { voiceNote.textContent = '录音超过 8 MB，请缩短后再试。'; return }
      voiceNote.textContent = '正在识别…'
      try {
        const result = await api('/api/tempo/voice/transcribe', {
          method: 'POST',
          body: JSON.stringify({audioBase64: await fileToBase64(blob), mimeType: blob.type})
        })
        assistantInput.value = result.text
        assistantInput.focus()
        voiceNote.textContent = '识别完成，请核对后发送。'
      } catch (error) { voiceNote.textContent = `识别失败：${error.message}` }
    }
    recorder.start()
    recording = true
    voiceBtn.textContent = '停止录音'
    voiceNote.textContent = '正在录音，再次点击停止。'
  } catch (error) {
    voiceNote.textContent = `无法使用麦克风：${error.message}`
  }
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]')
  if (!button) return
  const action = button.dataset.action
  const id = button.dataset.id
  try {
    if (action === 'complete-task') {
      await api(`/api/tempo/tasks/${encodeURIComponent(id)}/complete`, {method: 'POST', body: JSON.stringify({expectedRevision: Number(button.dataset.revision)})})
      await refresh()
    } else if (action === 'delete-task') {
      if (!window.confirm('确定删除这项任务吗？删除后不可恢复。')) return
      await api(`/api/tempo/tasks/${encodeURIComponent(id)}?expectedRevision=${Number(button.dataset.revision)}`, {method: 'DELETE'})
      await refresh()
    } else if (action === 'delete-document') {
      if (!window.confirm('确定删除这份文档及其索引吗？')) return
      await api(`/api/tempo/documents/${encodeURIComponent(id)}`, {method: 'DELETE'})
      await refresh()
    } else if (action === 'read-notification') {
      await markNotificationRead(id)
    } else if (action === 'speak') {
      await speak(button.dataset.speechId)
    }
  } catch (error) { showToast(error.message) }
})

voiceBtn.addEventListener('click', toggleVoice)
refresh()
setInterval(refresh, 10000)
