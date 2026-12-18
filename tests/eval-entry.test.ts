import test from 'node:test'
import assert from 'node:assert/strict'
import { startEvaluationServer } from '../server/eval-main.ts'
import type { LlmProvider } from '../server/tempo-providers.ts'

test('evaluation entry serves a dashboard, local controls and a link to the correct assistant', async t => {
  const app = await startEvaluationServer({port:0, assistantPort:4401, dbFile:':memory:', apiKey:''})
  t.after(() => app.stop())
  const url = 'http://127.0.0.1:' + app.port
  const homepage = await fetch(url + '/eval')
  assert.equal(homepage.status, 200)
  assert.match(await homepage.text(), /评测/)
  const back = await fetch(url + '/assistant', {redirect:'manual'})
  assert.equal(back.headers.get('location'), 'http://127.0.0.1:4401/')
  const catalog = await fetch(url + '/api/eval/catalog').then(r => r.json())
  assert.equal(catalog.liveAvailable, false)
  assert.ok(catalog.cases.length >= 12)
  const foreign = await fetch(url + '/api/eval/runs', {
    method:'POST', headers:{origin:'http://elsewhere.example','content-type':'application/json'}, body:'{"mode":"baseline"}'
  })
  assert.equal(foreign.status, 403)
  assert.deepEqual(await fetch(url + '/api/eval/runs').then(r=>r.json()), {runs:[]})
  assert.equal((await fetch(url + '/api/state')).status, 404)
})

test('evaluation entry follows a configured non-OpenAI model provider', async t => {
  const provider: LlmProvider = {
    capability: 'llm',
    id: 'deepseek',
    model: 'deepseek-chat',
    available: true,
    describe: () => ({capability: 'llm', id: 'deepseek', model: 'deepseek-chat', available: true}),
    chat: async () => ({content: '{}', toolCalls: [], model: 'deepseek-chat'})
  }
  const app = await startEvaluationServer({port: 0, dbFile: ':memory:', provider})
  t.after(() => app.stop())
  const catalog = await fetch('http://127.0.0.1:' + app.port + '/api/eval/catalog').then(r => r.json())
  assert.equal(catalog.liveAvailable, true)
  assert.equal(catalog.modelName, 'deepseek-chat')
})
