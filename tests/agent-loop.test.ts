import test from 'node:test'
import assert from 'node:assert/strict'
import {runAgentLoop} from '../server/agent-loop.ts'

function llm(responses: any[]) {
  let index = 0
  return {
    capability: 'llm' as const, id: 'fake', model: 'fake', available: true,
    describe: () => ({capability: 'llm', id: 'fake', model: 'fake', available: true}),
    async chat() { return responses[Math.min(index++, responses.length - 1)] },
  } as any
}

test('agent loop executes tools, appends tool messages and stops on a terminal result', async () => {
  const calls: any[] = []
  const provider = llm([
    {content: '', toolCalls: [{id: 'c1', function: {name: 'lookup', arguments: '{"q":"x"}'}}]},
    {content: '', toolCalls: [{id: 'c2', function: {name: 'finish', arguments: '{"answer":42}'}}]},
  ])
  const result = await runAgentLoop({
    llm: provider, messages: [{role: 'user', content: 'go'}], tools: [],
    execute(name, args) {
      calls.push({name, args})
      return name === 'finish' ? {ok: true, stop: true, answer: args.answer} : {ok: true, result: 'found'}
    }
  })
  assert.equal(result.rounds, 2)
  assert.equal(result.stoppedByLimit, false)
  assert.equal(result.stopResult?.answer, 42)
  assert.deepEqual(calls, [{name: 'lookup', args: {q: 'x'}}, {name: 'finish', args: {answer: 42}}])
  const tool = result.messages.find((message: any) => message.role === 'tool')
  assert.equal(tool?.tool_call_id, 'c1')
  assert.match(tool?.content || '', /found/)
  assert.equal(result.toolCalls.length, 2)
})

test('agent loop reports invalid tool JSON and stops at the round cap', async () => {
  const provider = llm([
    {content: '', toolCalls: [{function: {name: 'lookup', arguments: '{not-json'}}]},
    {content: '', toolCalls: [{function: {name: 'lookup', arguments: '{}'}}]},
  ])
  const result = await runAgentLoop({
    llm: provider, messages: [{role: 'user', content: 'go'}], tools: [], maxRounds: 2,
    execute: () => ({ok: true, result: 'still working'}),
  })
  assert.equal(result.rounds, 2)
  assert.equal(result.stoppedByLimit, true)
  assert.equal(result.toolCalls[0].ok, false)
  const tool = result.messages.find((message: any) => message.role === 'tool')
  assert.match(tool?.content || '', /有效 JSON/)
})
