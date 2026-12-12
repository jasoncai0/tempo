import { button, element, icon } from './ui-view.js'

const categoryNames = { chat: '对话', task: '任务', tools: '工具调用', memory: '记忆' }
const runStates = { queued: '排队中', running: '运行中', completed: '已完成', interrupted: '已中断', error: '出错' }
const caseStates = { pending: '等待中', running: '运行中', passed: '通过', failed: '未通过', error: '出错', interrupted: '已中断' }
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
})
const formatScore = value => Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '—'
const active = run => ['queued','running'].includes(run?.status)
const modeLabel = mode => mode === 'live' ? '在线模型' : '规则基线'

export function reportScore(run) {
  return run?.status === 'completed' ? formatScore(run.score) : '—'
}

export function categoryScores(results) {
  const groups = new Map()
  for (const result of results) {
    const group = groups.get(result.category) || { total: 0, finished: 0, sum: 0 }
    group.total++
    if (['passed','failed','error'].includes(result.status) && Number.isFinite(result.score)) {
      group.finished++
      group.sum += result.score
    }
    groups.set(result.category, group)
  }
  return new Map([...groups].map(([name, {total, finished, sum}]) =>
    [name, {total, finished, score: finished === total ? sum / total : null}]))
}

function formatTime(value) {
  const date = new Date(value)
  return value && Number.isFinite(date.getTime()) ? timeFormat.format(date) : ''
}

function caseRow(result) {
  const name = element('span','case-name', element('b','',result.title),
    element('span','meta',categoryNames[result.category] || result.category))
  const stateTone = { passed:'good', failed:'failed', error:'failed', running:'waiting' }[result.status] || ''
  const summary = element('summary','',icon('right'),name,
    element('span','task-status '+stateTone,caseStates[result.status] || '待评测'),
    element('span','case-score',formatScore(result.score)))
  const content = element('div','case-content')
  if (Number.isFinite(result.durationMs)) content.append(element('p','meta','用时 '+(result.durationMs / 1000).toLocaleString('zh-CN',{maximumFractionDigits:2})+' 秒'))
  if (result.error) content.append(element('p','eval-error',result.error))
  if (result.checks?.length) content.append(element('h3','','评分依据'))
  for (const check of result.checks || []) {
    const label = element('div','check-label',element('b','',check.label),
      element('span','task-status '+(check.passed ? 'good' : 'failed'),check.passed ? '通过' : '未通过'),
      element('span','meta','权重 '+check.weight))
    if (check.critical) label.append(element('span','task-status waiting','关键项'))
    const pair = element('dl','check-pair')
    for (const [title, value] of [['预期',check.expected],['实际',check.actual]]) {
      pair.append(element('div','',element('dt','',title),element('dd','',value ?? '—')))
    }
    content.append(element('div','check-item'+(check.passed ? '' : ' failed'),label,pair))
  }
  if (result.evidence?.length) content.append(element('h3','','执行证据'))
  for (const evidence of result.evidence || []) {
    content.append(element('div','evidence-item',element('b','',evidence.label),element('p','',evidence.text)))
  }
  if (!result.checks?.length && !result.evidence?.length && !result.error) {
    content.append(element('p','meta',result.status === 'interrupted' ? '本用例已中断，未生成证据。' : '等待执行结果。'))
  }
  return element('details','report-case',summary,content)
}

async function request(path, options) {
  const response = await fetch('/api/eval/'+path, options)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || data.message || '请求失败（'+response.status+'）')
  return data
}

function mount() {
  const $ = id => document.getElementById(id)
  const selected = new Set()
  const pickerGroups = []
  let catalog = null
  let runs = []
  let selectedId = ''
  let requestedRun = new URLSearchParams(location.search).get('run')
  let displayedRun = null
  let loadingDetail = false
  let starting = false
  let timer
  let historyRequest = 0
  let detailRequest = 0
  let resultsSnapshot = ''
  let historySnapshot = ''
  const caseSignatures = new WeakMap()
  for (const target of document.querySelectorAll('[data-icon]')) target.replaceChildren(icon(target.dataset.icon))

  function showError(id, message, retry) {
    const node = $(id)
    node.hidden = !message
    node.replaceChildren()
    if (message) {
      node.append(message)
      if (retry) node.append(button('重试','text-action',retry))
    }
  }

  function updateControls() {
    $('selected-count').textContent = catalog ? '已选 '+selected.size+' / '+catalog.cases.length+' 项' : '尚未加载用例'
    $('select-all').disabled = !catalog || selected.size === catalog.cases.length
    $('select-none').disabled = selected.size === 0
    $('start-run').disabled = !selected.size || starting || runs.some(active)
    $('start-label').textContent = starting ? '正在提交…' : runs.some(active) ? '评测进行中' : '开始评测'
    for (const group of pickerGroups) {
      const count = group.items.filter(item => selected.has(item.id)).length
      group.check.checked = count === group.items.length
      group.check.indeterminate = count > 0 && count < group.items.length
      group.count.textContent = count+' / '+group.items.length
      for (const item of group.items) item.checkbox.checked = selected.has(item.id)
    }
  }

  function pick(ids, checked) {
    for (const id of ids) {
      if (checked) selected.add(id)
      else selected.delete(id)
    }
    updateControls()
  }

  function showCatalog() {
    const list = $('case-picker')
    list.replaceChildren()
    pickerGroups.length = 0
    selected.clear()
    const groups = new Map()
    for (const entry of catalog.cases) {
      selected.add(entry.id)
      if (!groups.has(entry.category)) groups.set(entry.category,[])
      groups.get(entry.category).push(entry)
    }
    for (const [category, entries] of groups) {
      const title = categoryNames[category] || category
      const choices = element('div','')
      choices.id = 'choices-'+pickerGroups.length
      choices.hidden = true
      const count = element('span','meta trailing')
      const check = element('input')
      check.type = 'checkbox'
      check.setAttribute('aria-label','选择'+title+'分类的全部用例')
      check.addEventListener('change',() => pick(entries.map(entry => entry.id),check.checked))
      const toggle = button(title,'picker-toggle',() => {
        choices.hidden = !choices.hidden
        toggle.setAttribute('aria-expanded',String(!choices.hidden))
      })
      toggle.append(count,icon('right'))
      toggle.setAttribute('aria-expanded','false')
      toggle.setAttribute('aria-controls',choices.id)
      const items = entries.map(entry => {
        const checkbox = element('input')
        checkbox.type = 'checkbox'
        checkbox.addEventListener('change',() => pick([entry.id],checkbox.checked))
        choices.append(element('label','case-option',checkbox,
          element('span','',element('b','',entry.title),element('small','meta',entry.description))))
        return {id:entry.id,checkbox}
      })
      pickerGroups.push({items,check,count})
      list.append(element('div','picker-group',element('div','picker-heading',check,toggle),choices))
    }
    if (!catalog.cases.length) list.append(element('p','meta','暂无可运行的用例。'))
    $('live-mode').disabled = !catalog.liveAvailable
    updateMode()
    updateControls()
  }

  function updateMode() {
    const liveName = catalog?.modelName ? '（'+catalog.modelName+'）' : ''
    $('mode-hint').textContent = $('live-mode').checked
      ? '使用已配置的在线模型'+liveName+'，会产生模型调用用量。'
      : (catalog?.liveAvailable ? '使用本地规则运行，无需调用模型。' : '使用本地规则运行。配置模型密钥后可启用在线评测。')
  }

  async function loadCatalog() {
    try {
      catalog = await request('catalog')
      showCatalog()
      showError('catalog-error','')
    } catch (error) {
      showError('catalog-error','用例加载失败。'+error.message,loadCatalog)
      updateControls()
    }
  }

  function renderHistory() {
    const select = $('run-history')
    const snapshot = JSON.stringify(runs.map(run => [run.id,run.startedAt,run.mode,run.status]))
    if (snapshot !== historySnapshot) {
      historySnapshot = snapshot
      const options = runs.map(run => {
        const option = element('option','',[formatTime(run.startedAt),modeLabel(run.mode),runStates[run.status]].filter(Boolean).join(' · '))
        option.value = run.id
        return option
      })
      select.replaceChildren(...(options.length ? options : [element('option','','暂无记录')]))
      select.disabled = options.length === 0
    }
    if (selectedId) select.value = selectedId
    updateControls()
  }

  function renderReport(run) {
    const results = run?.results || []
    $('run-score').textContent = reportScore(run)
    $('run-progress').textContent = run ? run.finished+' / '+run.total : '—'
    $('run-passed').textContent = run ? run.passed : '—'
    $('run-critical').textContent = run ? run.criticalFailures : '—'
    $('run-critical').classList.toggle('has-failures',run?.criticalFailures > 0)
    const caption = run ? [
      runStates[run.status], modeLabel(run.mode), run.mode === 'live' ? run.modelName : '',
      run.version && '用例集 v'+run.version, run.build && '助手版本 '+run.build, run.endedAt && '结束于 '+formatTime(run.endedAt), run.error
    ].filter(Boolean).join(' · ') : loadingDetail ? '正在加载评测报告…' : '暂无评测记录。选择用例并开始评测后，可在这里查看结果。'
    $('run-caption').textContent = caption
    const categories = categoryScores(results)
    $('category-coverage').textContent = '覆盖 '+categories.size+' / '+Object.keys(categoryNames).length+' 类'
    const rows = []
    for (const [id, name] of Object.entries(categoryNames)) {
      const group = categories.get(id)
      const score = group?.score
      const value = Number.isFinite(score) ? formatScore(score)+' 分' : group ? group.finished+' / '+group.total+' 完成' : '—'
      const fill = element('div','category-fill'+(score != null && score < 80 ? ' low' : ''))
      fill.style.width = (Number.isFinite(score) ? score : 0)+'%'
      rows.push(element('div','',element('div','category-line',element('span','',name),element('strong','',value)),element('div','category-track',fill)))
    }
    $('categories').replaceChildren(...rows)
    $('result-count').textContent = results.length+' 项'
    const snapshot = JSON.stringify([selectedId,loadingDetail && !run,results])
    if (snapshot === resultsSnapshot) return
    resultsSnapshot = snapshot
    const container = $('case-results')
    // Keep finished rows mounted while the remaining cases run, preserving focus and disclosures.
    const existing = new Map([...container.children].map(node => [node.dataset.caseKey,node]))
    const children = results.map(result => {
      const key = selectedId+'/'+result.caseId
      const previous = existing.get(key)
      const signature = JSON.stringify(result)
      if (previous && caseSignatures.get(previous) === signature) return previous
      const row = caseRow(result)
      row.open = Boolean(previous?.open)
      row.dataset.caseKey = key
      caseSignatures.set(row,signature)
      return row
    })
    if (!children.length) children.push(element('p','placeholder',loadingDetail ? '正在加载用例结果…' : run ? '尚无用例结果。' : '开始评测后，可逐项查看预期、实际表现和执行证据。'))
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      const previous = container.children[i]
      if (previous === child) continue
      if (previous && child.dataset.caseKey && previous.dataset.caseKey === child.dataset.caseKey) previous.replaceWith(child)
      else container.insertBefore(child,previous || null)
    }
    while (container.children.length > children.length) container.lastElementChild.remove()
  }

  async function loadDetail(id) {
    const token = ++detailRequest
    try {
      const {run} = await request('runs/'+encodeURIComponent(id))
      if (token !== detailRequest || selectedId !== id) return
      loadingDetail = false
      displayedRun = run
      runs = runs.map(record => record.id === id ? {...record,status:run.status} : record)
      renderHistory()
      renderReport(run)
      showError('report-error','')
    } catch (error) {
      if (token !== detailRequest || selectedId !== id) return
      loadingDetail = false
      if (!displayedRun) {
        renderReport(null)
        $('run-caption').textContent = '评测报告暂时无法读取。'
        $('case-results').replaceChildren(element('p','placeholder','请重试读取报告。'))
      }
      showError('report-error','报告加载失败。'+error.message,() => loadDetail(id))
    }
  }

  function selectRun(id) {
    selectedId = id
    displayedRun = null
    loadingDetail = Boolean(id)
    showError('report-error','')
    renderHistory()
    renderReport(null)
    if (id) return loadDetail(id)
  }

  function schedulePoll() {
    clearTimeout(timer)
    if (runs.some(active) || active(displayedRun)) timer = setTimeout(refreshHistory,1200)
  }

  async function refreshHistory() {
    const token = ++historyRequest
    try {
      const data = await request('runs')
      if (token !== historyRequest) return
      runs = data.runs
      showError('history-error','')
      const existing = runs.find(run => run.id === selectedId)
      if (!existing) {
        const first=runs.find(run=>run.id===requestedRun) || runs[0]
        requestedRun=null
        await selectRun(first?.id || '')
      }
      else {
        renderHistory()
        if (!displayedRun || active(displayedRun) || existing.status !== displayedRun.status) await loadDetail(selectedId)
      }
    } catch (error) {
      if (token !== historyRequest) return
      if (!runs.length) {
        $('run-caption').textContent = '运行记录暂时无法读取。'
        $('case-results').replaceChildren(element('p','placeholder','请重试读取运行记录。'))
      }
      showError('history-error','运行记录加载失败。'+error.message,refreshHistory)
    } finally {
      if (token === historyRequest) schedulePoll()
    }
  }

  $('run-form').addEventListener('submit',async event => {
    event.preventDefault()
    if ($('start-run').disabled) return
    starting = true
    updateControls()
    showError('start-error','')
    try {
      const body = {mode:$('live-mode').checked ? 'live' : 'baseline',caseIds:[...selected]}
      const {run} = await request('runs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      historyRequest++
      runs = [run,...runs.filter(item => item.id !== run.id)]
      await selectRun(run.id)
      schedulePoll()
    } catch (error) {
      showError('start-error','启动失败。'+error.message)
      await refreshHistory()
    } finally {
      starting = false
      updateControls()
    }
  })
  $('select-all').addEventListener('click',() => pick(catalog.cases.map(entry => entry.id),true))
  $('select-none').addEventListener('click',() => pick([...selected],false))
  $('run-history').addEventListener('change',() => { selectRun($('run-history').value).then(schedulePoll) })
  for (const input of document.querySelectorAll('[name="mode"]')) input.addEventListener('change',updateMode)
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden) refreshHistory()
  })
  loadCatalog()
  refreshHistory()
}

if (typeof document !== 'undefined') mount()
