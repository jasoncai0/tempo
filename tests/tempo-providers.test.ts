import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmbeddingProvider, createLlmProvider, createProviderRegistry,
  createSttProvider, createTtsProvider
} from '../server/tempo-providers.ts'

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json'}})
}
function callsOf(fetchImpl: (url: string, init?: any) => Promise<Response>) {
  const calls: Array<{url: string; init: any}> = []
  return {
    calls,
    fetch: async (url: string, init?: any) => {
      calls.push({url, init})
      return fetchImpl(url, init)
    }
  }
}

test('provider registry defaults to local embeddings and optional voice', () => {
  const registry = createProviderRegistry({})
  assert.equal(registry.llm.id, 'openai')
  assert.equal(registry.llm.available, false)
  assert.match(registry.llm.reason || '', /OPENAI_API_KEY/)
  assert.equal(registry.embedding.id, 'ollama')
  assert.equal(registry.embedding.available, true)
  assert.equal(registry.embedding.dimension, 1024)
  assert.equal(registry.stt.id, 'none')
  assert.equal(registry.stt.available, false)
  assert.equal(registry.tts.id, 'none')
  assert.equal(registry.tts.available, false)
  assert.equal(registry.describe().length, 4)
})

test('DeepSeek and Volcengine Ark LLM adapters share OpenAI-compatible chat', async () => {
  const deepseekCall = callsOf(async () => json({
    model: 'deepseek-chat',
    choices: [{message: {content: '可以', tool_calls: [{id: 'call-a', type: 'function', function: {name: 'search_knowledge', arguments: '{}'}}]}}]
  }))
  const deepseek = createLlmProvider('deepseek', {DEEPSEEK_API_KEY: 'sk-ds', TEMPO_LLM_MODEL: 'deepseek-chat'}, deepseekCall.fetch)
  assert.equal(deepseek.available, true)
  const result = await deepseek.chat([{role: 'user', content: '帮我查资料'}], {
    tools: [{type: 'function', function: {name: 'search_knowledge', description: '检索', parameters: {type: 'object'}}}]
  })
  assert.equal(deepseekCall.calls[0].url, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(deepseekCall.calls[0].init.headers.authorization, 'Bearer sk-ds')
  assert.equal(deepseekCall.calls[0].init.headers['x-provider'], 'deepseek')
  const body = JSON.parse(deepseekCall.calls[0].init.body)
  assert.equal(body.model, 'deepseek-chat')
  assert.equal(body.tools[0].function.name, 'search_knowledge')
  assert.equal(body.tool_choice, 'auto')
  assert.equal(result.content, '可以')
  assert.equal(result.toolCalls[0].id, 'call-a')

  const arkCall = callsOf(async () => json({model: 'ep-1', choices: [{message: {content: '火山回复'}}]}))
  const ark = createLlmProvider('volcengine', {ARK_API_KEY: 'ark-key', ARK_MODEL: 'ep-1'}, arkCall.fetch)
  assert.equal(ark.available, true)
  const arkResult = await ark.chat([{role: 'user', content: '你好'}])
  assert.equal(arkCall.calls[0].url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions')
  assert.equal(arkCall.calls[0].init.headers.authorization, 'Bearer ark-key')
  assert.equal(JSON.parse(arkCall.calls[0].init.body).model, 'ep-1')
  assert.equal(arkResult.content, '火山回复')

  const missing = createLlmProvider('deepseek', {}, async () => json({}))
  assert.equal(missing.available, false)
  await assert.rejects(missing.chat([{role: 'user', content: 'hi'}]), (error: any) => error.status === 503)
})

test('Ollama local embedding adapter sends the expected input and validates dimension', async t => {
  const embeddingCall = callsOf(async () => json({embeddings: [[1, 0, 0], [0, 1, 0]]}))
  const embedding = createEmbeddingProvider('ollama', {TEMPO_EMBED_DIM: '3'}, embeddingCall.fetch)
  assert.equal(embedding.available, true)
  const vectors = await embedding.embed(['出差证件', '客户会议'])
  assert.equal(embeddingCall.calls[0].url, 'http://127.0.0.1:11434/api/embed')
  const body = JSON.parse(embeddingCall.calls[0].init.body)
  assert.equal(body.model, 'bge-m3')
  assert.deepEqual(body.input, ['出差证件', '客户会议'])
  assert.deepEqual(vectors, [[1, 0, 0], [0, 1, 0]])

  const wrong = createEmbeddingProvider('ollama', {TEMPO_EMBED_DIM: '3'}, async () => json({embeddings: [[1, 0]]}))
  await assert.rejects(wrong.embed(['x']), (error: any) => error.status === 502 && /维向量/.test(error.message))
})

test('OpenAI STT and TTS adapters work with the OpenAI API shape', async () => {
  const sttCall = callsOf(async () => json({text: '你好世界'}))
  const stt = createSttProvider('openai', {OPENAI_API_KEY: 'sk-openai'}, sttCall.fetch)
  const text = await stt.transcribe(new Uint8Array([1, 2, 3]), {mimeType: 'audio/wav'})
  assert.equal(text, '你好世界')
  assert.equal(sttCall.calls[0].url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.equal(sttCall.calls[0].init.headers.authorization, 'Bearer sk-openai')
  assert.ok(sttCall.calls[0].init.body instanceof FormData)
  assert.equal(sttCall.calls[0].init.body.get('model'), 'gpt-4o-mini-transcribe')
  assert.equal(sttCall.calls[0].init.body.get('file').name, 'audio.wav')

  const ttsCall = callsOf(async () => new Response(new Uint8Array([1, 2, 3]), {
    status: 200, headers: {'content-type': 'audio/mpeg'}
  }))
  const tts = createTtsProvider('openai', {OPENAI_API_KEY: 'sk-openai'}, ttsCall.fetch)
  const speech = await tts.synthesize('你好')
  assert.deepEqual(Array.from(speech.audio), [1, 2, 3])
  assert.equal(speech.mimeType, 'audio/mpeg')
  assert.equal(ttsCall.calls[0].url, 'https://api.openai.com/v1/audio/speech')
  const ttsBody = JSON.parse(ttsCall.calls[0].init.body)
  assert.equal(ttsBody.model, 'gpt-4o-mini-tts')
  assert.equal(ttsBody.voice, 'alloy')
  assert.equal(ttsBody.input, '你好')
})

test('Volcengine STT and TTS adapters use the vendor endpoints and return usable results', async () => {
  const sttCall = callsOf(async () => json({result: {text: '火山识别'}}))
  const stt = createSttProvider('volcengine', {VOLC_STT_APP_ID: 'app-id', VOLC_STT_TOKEN: 'token'}, sttCall.fetch)
  assert.equal(stt.available, true)
  assert.equal(await stt.transcribe(new Uint8Array([1]), {mimeType: 'audio/webm'}), '火山识别')
  assert.equal(sttCall.calls[0].url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash')
  assert.equal(sttCall.calls[0].init.headers['X-Api-App-Key'], 'app-id')
  assert.equal(sttCall.calls[0].init.headers['X-Api-Access-Key'], 'token')
  assert.equal(sttCall.calls[0].init.headers['X-Api-Resource-Id'], 'volc.bigasr.auc_turbo')
  const sttBody = JSON.parse(sttCall.calls[0].init.body)
  assert.equal(sttBody.audio.format, 'webm')
  assert.equal(sttBody.audio.data, 'AQ==')
  assert.equal(sttBody.request.model_name, 'bigmodel')

  const ttsCall = callsOf(async () => json({data: Buffer.from([7, 8]).toString('base64')}))
  const tts = createTtsProvider('volcengine', {VOLC_TTS_APP_ID: 'app-id', VOLC_TTS_TOKEN: 'token'}, ttsCall.fetch)
  const speech = await tts.synthesize('测试语音')
  assert.deepEqual(Array.from(speech.audio), [7, 8])
  assert.equal(speech.mimeType, 'audio/mpeg')
  assert.equal(ttsCall.calls[0].url, 'https://openspeech.bytedance.com/api/v1/tts')
  assert.equal(ttsCall.calls[0].init.headers.authorization, 'Bearer;token')
  const ttsBody = JSON.parse(ttsCall.calls[0].init.body)
  assert.equal(ttsBody.app.appid, 'app-id')
  assert.equal(ttsBody.app.cluster, 'volcano_tts')
  assert.equal(ttsBody.audio.voice_type, 'zh_female_shuangkuaisisi_moon_bigtts')
  assert.equal(ttsBody.request.text, '测试语音')
})

test('providers report missing configuration instead of crashing at startup', async () => {
  const registry = createProviderRegistry({
    TEMPO_LLM_PROVIDER: 'deepseek',
    TEMPO_EMBED_PROVIDER: 'ollama',
    TEMPO_STT_PROVIDER: 'volcengine',
    TEMPO_TTS_PROVIDER: 'volcengine'
  })
  assert.equal(registry.llm.id, 'deepseek')
  assert.equal(registry.llm.available, false)
  assert.equal(registry.embedding.id, 'ollama')
  assert.equal(registry.stt.available, false)
  assert.match(registry.stt.reason || '', /VOLC_STT_APP_ID/)
  assert.equal(registry.tts.available, false)
  assert.match(registry.tts.reason || '', /VOLC_TTS_APP_ID/)

  const compatible = createSttProvider('openai-compatible', {TEMPO_COMPAT_API_KEY: 'k'}, async () => json({}))
  assert.equal(compatible.available, false)
  assert.match(compatible.reason || '', /TEMPO_COMPAT_BASE_URL/)

  const openaiEmbedding = createEmbeddingProvider('openai', {}, async () => json({}))
  assert.equal(openaiEmbedding.available, false)
  assert.match(openaiEmbedding.reason || '', /OPENAI_API_KEY/)
})

test('provider registry selects configured vendor ids', () => {
  const registry = createProviderRegistry({
    TEMPO_LLM_PROVIDER: 'volcengine',
    ARK_API_KEY: 'ark', ARK_MODEL: 'ep-1',
    TEMPO_EMBED_PROVIDER: 'ollama',
    TEMPO_STT_PROVIDER: 'volcengine', VOLC_STT_APP_ID: 'a', VOLC_STT_TOKEN: 't',
    TEMPO_TTS_PROVIDER: 'openai', OPENAI_API_KEY: 'sk'
  })
  assert.equal(registry.llm.id, 'volcengine')
  assert.equal(registry.stt.id, 'volcengine')
  assert.equal(registry.tts.id, 'openai')
  assert.equal(registry.embedding.id, 'ollama')
  assert.deepEqual(registry.describe().map(item => item.capability), ['llm', 'embedding', 'stt', 'tts'])
})
