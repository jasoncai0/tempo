import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {createDecisionModel} from '../server/model.ts'
import {handleVoice} from '../server/voice.ts'

function description(capability: string, id: string, model: string, extra: Record<string, unknown> = {}) {
  return {capability, id, model, available: true, ...extra}
}

function createProviders(options: {stt?: any; tts?: any; llm?: any} = {}): any {
  return {
    stt: options.stt,
    tts: options.tts,
    llm: options.llm
  }
}

async function voiceServer(t: any, providers: any) {
  const server = createServer((req, res) => {
    const path = new URL(req.url || '/', 'http://127.0.0.1').pathname
    void handleVoice(req, res, path, {providers}).then(handled => {
      if (!handled) {
        res.statusCode = 404
        res.end()
      }
    }).catch(error => {
      res.statusCode = 500
      res.end(String(error?.message || error))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return base
}

test('decision model calls the configured LLM provider instead of OpenAI Responses', async () => {
  let received: any
  const provider: any = {
    capability: 'llm',
    id: 'deepseek',
    model: 'deepseek-chat',
    available: true,
    describe: () => description('llm', 'deepseek', 'deepseek-chat'),
    async chat(messages: any[], options: any) {
      received = {messages, options}
      return {
        content: JSON.stringify({
          kind: 'calendar_add',
          instructions: '把会议加到日历',
          input: {title: '项目评审', startAt: '2026-12-19T15:00:00+08:00'}
        }),
        toolCalls: [],
        model: 'deepseek-chat'
      }
    }
  }
  const decide = createDecisionModel({provider})
  const result = await decide({kind: 'route', instructions: '解析用户意图', input: {text: '明天下午三点项目评审'}})
  assert.equal((result as any).kind, 'calendar_add')
  assert.equal((result as any).input.title, '项目评审')
  assert.match(received.messages[0].content, /只返回一个 JSON 对象/)
  assert.deepEqual(decide.status(), {
    configured: true,
    model: 'deepseek-chat',
    provider: 'deepseek',
    lastError: ''
  })
})

test('voice speech and correction use the configured TTS and LLM providers', async t => {
  const speechCalls: any[] = []
  const tts: any = {
    capability: 'tts',
    id: 'volcengine',
    model: 'volcano_tts',
    available: true,
    describe: () => description('tts', 'volcengine', 'volcano_tts', {voices: ['zh_female_shuangkuaisisi_moon_bigtts']}),
    async synthesize(text: string, options: any) {
      speechCalls.push({text, options})
      return {audio: Uint8Array.from([1, 2, 3, 4]), mimeType: 'audio/pcm'}
    }
  }
  let correctionInput: any[] | undefined
  const llm: any = {
    capability: 'llm',
    id: 'deepseek',
    model: 'deepseek-chat',
    available: true,
    describe: () => description('llm', 'deepseek', 'deepseek-chat'),
    async chat(messages: any[]) {
      correctionInput = messages
      return {content: '起草一封邮件', toolCalls: [], model: 'deepseek-chat'}
    }
  }
  const base = await voiceServer(t, createProviders({tts, llm}))

  const speech = await fetch(base + '/api/voice/speech', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      text: '明天下午开会',
      format: 'pcm',
      voice: 'zh_female_shuangkuaisisi_moon_bigtts'
    })
  })
  assert.equal(speech.status, 200)
  assert.match(speech.headers.get('content-type') || '', /audio\/pcm/)
  assert.deepEqual([...new Uint8Array(await speech.arrayBuffer())], [1, 2, 3, 4])
  assert.deepEqual(speechCalls, [{
    text: '明天下午开会',
    options: {voice: 'zh_female_shuangkuaisisi_moon_bigtts', format: 'pcm'}
  }])

  const rejected = await fetch(base + '/api/voice/speech', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({text: '测试', voice: 'bogus'})
  })
  assert.equal(rejected.status, 400)
  assert.equal(speechCalls.length, 1)

  const correction = await fetch(base + '/api/voice/correct', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({text: '起草一封右件'})
  })
  assert.equal(correction.status, 200)
  assert.equal((await correction.json()).text, '起草一封邮件')
  assert.equal(correctionInput?.[0].role, 'system')
  assert.equal(correctionInput?.[1].content, '起草一封右件')
})

test('voice speech keeps streaming when the configured TTS provider supports it', async t => {
  let streamed: any
  const tts: any = {
    capability: 'tts',
    id: 'openai',
    model: 'gpt-4o-mini-tts',
    available: true,
    describe: () => description('tts', 'openai', 'gpt-4o-mini-tts', {voices: ['coral', 'alloy', 'onyx']}),
    async streamSynthesize(text: string, options: any) {
      streamed = {text, options}
      return {
        audio: new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.from([5, 6]))
            controller.close()
          }
        }),
        mimeType: 'audio/pcm'
      }
    },
    async synthesize() { throw new Error('streaming provider should not buffer') }
  }
  const base = await voiceServer(t, createProviders({tts}))
  const response = await fetch(base + '/api/voice/speech', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({text: '流式播报', format: 'pcm', voice: 'coral'})
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') || '', /audio\/pcm/)
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [5, 6])
  assert.equal(streamed.text, '流式播报')
  assert.equal(streamed.options.voice, 'coral')
  assert.equal(streamed.options.format, 'pcm')
  assert.ok(streamed.options.signal)
})

test('voice start routes through a configured Volcengine batch STT provider', async t => {
  const audioCalls: any[] = []
  const stt: any = {
    capability: 'stt',
    id: 'volcengine',
    model: 'bigmodel',
    available: true,
    describe: () => description('stt', 'volcengine', 'bigmodel'),
    async transcribe(audio: Uint8Array, options: any) {
      audioCalls.push({audio, options})
      return '明天下午三点开会'
    }
  }
  const base = await voiceServer(t, createProviders({stt}))
  const started = await fetch(base + '/api/voice/start', {method: 'POST'})
  assert.equal(started.status, 201)
  const {connectionId} = await started.json()

  const audio = Buffer.from([1, 2, 3, 4]).toString('base64')
  const sent = await fetch(`${base}/api/voice/${connectionId}/audio`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({sequence: 1, packets: [{id: 'turn-a', audio}, {id: 'turn-a', end: true}]})
  })
  assert.equal(sent.status, 200)

  const events = await fetch(`${base}/api/voice/${connectionId}/events`, {
    signal: AbortSignal.timeout(3000)
  })
  assert.equal(events.status, 200)
  const reader = events.body!.getReader()
  const decoder = new TextDecoder()
  let streamed = ''
  try {
    while (!streamed.includes('"type":"final"')) {
      const {value, done} = await reader.read()
      if (done) break
      streamed += decoder.decode(value, {stream: true})
    }
  } finally {
    await reader.cancel()
  }
  assert.match(streamed, /"type":"ready"/)
  assert.match(streamed, /"type":"final"/)
  assert.match(streamed, /明天下午三点开会/)
  assert.equal(audioCalls.length, 1)
  assert.equal(audioCalls[0].options.mimeType, 'audio/wav')
  assert.equal(Buffer.from(audioCalls[0].audio.subarray(0, 4)).toString(), 'RIFF')
})
