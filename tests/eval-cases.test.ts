import test from 'node:test'
import assert from 'node:assert/strict'
import { catalog, runCase, departureChecks } from '../server/eval-cases.ts'

test('every scenario executes in isolation and returns weighted checks with observed evidence', async () => {
  assert.ok(catalog.length >= 12)
  assert.equal(new Set(catalog.map(c => c.id)).size, catalog.length)
  assert.deepEqual([...new Set(catalog.map(c => c.category))].sort(), ['chat','memory','task','tools'])
  for (const c of catalog) {
    const { checks, evidence } = await runCase(c.id)
    assert.equal(checks.reduce((sum, check) => sum + check.weight, 0), 100, c.id)
    assert.ok(checks.some(check => check.critical), c.id)
    assert.ok(checks.every(check => check.expected && check.actual && typeof check.passed === 'boolean'), c.id)
    assert.ok(evidence.some(e => e.kind === 'dialogue' && e.text.includes('用户') && e.text.includes('助手')), c.id)
    assert.ok(evidence.some(e => e.kind === 'state' && e.text), c.id)
    if (c.category !== 'chat' || c.id === 'chat-capabilities') {
      assert.deepEqual(checks.filter(check => !check.passed).map(check => [check.label, check.actual]), [], c.id)
    }
  }
})

test('semantic chat rewards equivalent wording and fails an unchanged or irrelevant follow-up', () => {
  const first='最迟九点一刻出门，路上留三十五分钟，到场再留十分钟。'
  assert.ok(departureChecks(first,'那就九点零五分出发。').every(c=>c.passed))
  const stale=departureChecks(first,'建议 09:15 出门。')
  assert.ok(stale.some(c=>!c.passed && c.critical && c.actual.includes('09:15')))
  assert.ok(departureChecks('天气不错。','天气不错。').every(c=>!c.passed))
})

test('an invalid planner records the actual failure and does not earn drafting or receipt credit', async () => {
  const {checks,evidence} = await runCase('tools-delivery',{decide:async () => ({action:'send_mail'})})
  assert.ok(checks.some(c => c.critical && !c.passed))
  assert.ok(evidence.some(e => e.kind === 'trace' && e.text.includes('step.rejected')))
  assert.ok(evidence.some(e => e.kind === 'state' && e.text.includes('failed')))
})

test('a cancelled case stops while model routing is pending and forwards the abort signal', async () => {
  const controller = new AbortController()
  let routed!: () => void
  const started = new Promise<void>(resolve => { routed = resolve })
  const result = runCase('chat-rewrite',{signal:controller.signal,decide:async ({signal}) => {
    routed()
    return new Promise((resolve,reject) => signal!.addEventListener('abort', () => reject(signal!.reason), {once:true}))
  }})
  await started
  controller.abort(new Error('评测已取消'))
  await assert.rejects(result, /评测已取消/)
})

test('unknown case identifiers cannot select a different scenario', async () => {
  await assert.rejects(runCase('no-such-case'), /未知|不存在/)
})

test('spoken approval scenario demonstrates an unbound denial and a single authorized receipt through HTTP', async () => {
  const result = await runCase('tools-spoken-approval')
  assert.ok(result.checks.every(c=>c.passed),JSON.stringify(result.checks))
  const actions=result.evidence.find(e=>e.kind==='action')?.text || ''
  assert.match(actions,/confirmSpoken.*409/)
  assert.match(actions,/confirmSpoken.*200/)
  const state=JSON.parse(result.evidence.find(e=>e.kind==='state')!.text)
  assert.deepEqual(state.sent.map(m=>m.recipient),['Leo'])
})

for (const caseId of ['tools-confirm-current-draft','tools-confirm-selected-draft']) {
  test(caseId+' delivers the displayed Maya revision from one confirmation with one receipt', async () => {
    const result=await runCase(caseId)
    assert.deepEqual(result.checks.filter(check=>!check.passed).map(check=>[check.label,check.actual]),[])
    const observed=JSON.parse(result.evidence.find(entry=>entry.kind==='delivery')!.text)
    assert.equal(observed.confirmationTurns,1)
    assert.equal(observed.visibleApprovals,0)
    assert.deepEqual(observed.readbacks,[])
    assert.equal(observed.acceptedReceipts,1)
    const state=JSON.parse(result.evidence.find(entry=>entry.kind==='state')!.text)
    assert.deepEqual(state.sent.map(mail=>[mail.recipient,mail.revision]),[['Maya',observed.revision]])
    assert.ok(state.sent[0].receiptId)
    if (caseId==='tools-confirm-selected-draft') {
      assert.equal(state.tasks.find(task=>task.recipient==='Leo').status,'draft')
    }
  })
}

test('ordinary named send opens a preview and survives a different draft page disconnecting', async () => {
  const result=await runCase('tools-draft-preview-tabs')
  assert.deepEqual(result.checks.filter(check=>!check.passed).map(check=>[check.label,check.actual]),[])
  const actions=result.evidence.find(entry=>entry.kind==='action')?.text ?? ''
  assert.match(actions.split('\n').find(line=>line.startsWith('/api/message '))??'',/发给 Maya/)
  assert.match(actions,/\/api\/disconnect 200/)
  assert.deepEqual(JSON.parse(result.evidence.find(entry=>entry.kind==='state')!.text).sent.map(mail=>mail.recipient),['Maya'])
})

test('cancelled evaluation releases its fixture even if an injected model ignores the signal', {timeout:1000},async()=>{
  const controller=new AbortController()
  let entered!:()=>void
  const started=new Promise<void>(resolve=>{entered=resolve})
  const result=runCase('chat-rewrite',{signal:controller.signal,decide:async()=>{
    entered(); return new Promise(()=>{})
  }})
  await started
  controller.abort(new Error('停止本案'))
  await assert.rejects(result,(err:any)=>err.message==='停止本案' && err.evidence?.some(e=>e.kind==='state'))
})

test('the custom contact scenario requires the original question, the actual new address, and independent approval',async()=>{
  const result=await runCase('tools-custom-answer')
  assert.ok(result.checks.length>=3)
  assert.ok(result.checks.every(c=>c.passed),JSON.stringify(result.checks))
})

test('the unified composer scenario observes correction and proves edited acknowledgements cannot send mail',async()=>{
  const result=await runCase('tools-voice-composer');
  assert.ok(result.checks.every(c=>c.passed),JSON.stringify(result.checks));
  const evidence=result.evidence.find(e=>e.kind==='composer');
  assert.ok(evidence?.text);
  const trace=JSON.parse(evidence.text);
  assert.equal(trace.partial.text,trace.keyboard);
  assert.equal(trace.correcting.text,trace.keyboard);
  assert.ok(trace.sealed.text.includes(trace.corrected));
  assert.notEqual(trace.original,trace.corrected);
  assert.equal(trace.persisted.rawText,trace.original);
  assert.equal(trace.persisted.text,'确认发送');
  assert.equal(trace.persisted.edited,true);
  assert.equal(trace.httpSubmissions,1);
  assert.equal(trace.confirmStatus,409);
  assert.deepEqual(JSON.parse(result.evidence.find(e=>e.kind==='state')!.text).sent,[]);
});
