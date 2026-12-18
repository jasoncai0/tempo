import type {LlmMessage, LlmProvider, LlmTool, LlmToolCall} from './tempo-providers.ts'
import type {Tracer} from './trace.ts'

export type AgentToolOutcome = {ok?: boolean; result?: any; error?: string; stop?: boolean; [key: string]: any}
export type AgentToolCallTrace = {name: string; ok: boolean; arguments: any}
export type AgentLoopResult = {
  content: string
  messages: LlmMessage[]
  toolCalls: AgentToolCallTrace[]
  rounds: number
  stoppedByLimit: boolean
  stopResult?: AgentToolOutcome
}
export type RunAgentLoopOptions = {
  llm: LlmProvider
  messages: LlmMessage[]
  tools: LlmTool[]
  execute: (name: string, args: any, call: LlmToolCall, round: number) => Promise<AgentToolOutcome> | AgentToolOutcome
  maxRounds?: number
  trace?: Tracer
}

function normalizeCalls(calls: LlmToolCall[] | undefined, round: number): LlmToolCall[] {
  return (calls || []).map((call, index) => ({
    ...call,
    type: 'function' as const,
    id: call.id || `call-${round}-${index}`,
    function: {
      name: call.function?.name || '',
      arguments: call.function?.arguments || '{}',
    },
  }))
}

function parseArgs(value: string): {ok: true; value: any} | {ok: false; error: string} {
  if (!value?.trim()) return {ok: true, value: {}}
  try {
    return {ok: true, value: JSON.parse(value)}
  } catch {
    return {ok: false, error: '工具参数不是有效 JSON'}
  }
}

/**
 * Shared tool-calling loop for intent recognition and task execution.
 * Providers see one OpenAI-compatible message protocol; tools own validation,
 * side effects, and the optional terminal action.
 */
export async function runAgentLoop(options: RunAgentLoopOptions): Promise<AgentLoopResult> {
  const maxRounds = Math.max(1, Math.min(12, options.maxRounds ?? 6))
  const messages = options.messages.map(message => ({...message}))
  const trace: AgentToolCallTrace[] = []
  let content = ''
  let stopResult: AgentToolOutcome | undefined
  let rounds = 0
  let stoppedByLimit = false

  for (let round = 0; round < maxRounds; round++) {
    rounds = round + 1
    const result = await options.llm.chat(messages, {tools: options.tools})
    const calls = normalizeCalls(result.toolCalls, round)
    content = result.content?.trim() || ''
    if (!calls.length) return {content, messages, toolCalls: trace, rounds, stoppedByLimit: false}
    messages.push({role: 'assistant', content: result.content || null, tool_calls: calls})

    for (const call of calls) {
      const name = call.function.name
      const parsed = parseArgs(call.function.arguments)
      let outcome: AgentToolOutcome
      if (!parsed.ok) {
        outcome = {ok: false, error: parsed.error}
      } else {
        try {
          const invoke = () => options.execute(name, parsed.value, call, round)
          outcome = options.trace
            ? await options.trace.runSpan(`工具 ${name}`, 'tool', {name, arguments: parsed.value}, invoke, {metadata: {round}})
            : await invoke()
        } catch (error: any) {
          outcome = {ok: false, error: error?.message || '工具执行失败'}
        }
      }
      const ok = outcome?.ok !== false
      trace.push({name, ok, arguments: parsed.ok ? parsed.value : {}})
      messages.push({role: 'tool', tool_call_id: call.id, name, content: JSON.stringify(outcome ?? {ok: false, error: '工具执行失败'})})
      if (outcome?.stop) stopResult = outcome
    }
    if (stopResult) return {content, messages, toolCalls: trace, rounds, stoppedByLimit: false, stopResult}
    if (round === maxRounds - 1) stoppedByLimit = true
  }
  return {content, messages, toolCalls: trace, rounds, stoppedByLimit}
}
