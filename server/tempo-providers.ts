import {randomUUID} from 'node:crypto'

export type LlmMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: LlmToolCall[]
  tool_call_id?: string
  name?: string
}
export type LlmToolCall = {
  id: string
  type: 'function'
  function: {name: string; arguments: string}
}
export type LlmTool = {
  type: 'function'
  function: {name: string; description: string; parameters: Record<string, any>}
}
export type LlmResult = {content: string; toolCalls: LlmToolCall[]; model: string}
export type LlmProvider = {
  capability: 'llm'
  id: string
  model: string
  available: boolean
  reason?: string
  chat(messages: LlmMessage[], options?: {tools?: LlmTool[]; signal?: AbortSignal}): Promise<LlmResult>
  describe(): ProviderDescription
}
export type EmbeddingProvider = {
  capability: 'embedding'
  id: string
  model: string
  dimension: number
  available: boolean
  reason?: string
  embed(texts: string[]): Promise<number[][]>
  describe(): ProviderDescription
}
export type SpeechToTextProvider = {
  capability: 'stt'
  id: string
  model: string
  available: boolean
  reason?: string
  apiKey?: string
  baseUrl?: string
  transcribe(audio: Uint8Array, options?: {mimeType?: string}): Promise<string>
  describe(): ProviderDescription
}
export type TextToSpeechProvider = {
  capability: 'tts'
  id: string
  model: string
  available: boolean
  reason?: string
  apiKey?: string
  baseUrl?: string
  synthesize(text: string, options?: {voice?: string; format?: 'mp3' | 'pcm'}): Promise<{audio: Uint8Array; mimeType: string}>
  streamSynthesize?(text: string, options?: {voice?: string; format?: 'mp3' | 'pcm'; signal?: AbortSignal}): Promise<{audio: ReadableStream<Uint8Array>; mimeType: string}>
  describe(): ProviderDescription
}
export type ProviderDescription = {
  capability: string
  id: string
  model: string
  available: boolean
  reason?: string
  voices?: string[]
}
export type ProviderRegistry = {
  llm: LlmProvider
  embedding: EmbeddingProvider
  stt: SpeechToTextProvider
  tts: TextToSpeechProvider
  describe(): ProviderDescription[]
}

type FetchImpl = typeof fetch
type Env = Record<string, string | undefined>

function configured(value: string | undefined) {
  return Boolean(value && value.trim())
}
function providerError(provider: string, status: number, message: string, code = 'provider_error') {
  return Object.assign(new Error(`[${provider}] ${message}`), {status, code})
}
function unavailable(provider: string, reason: string) {
  return providerError(provider, 503, reason, 'provider_unavailable')
}
function endpoint(base: string, path: string) {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}
async function readJson(res: Response, provider: string) {
  const raw = await res.text()
  let data: any
  try { data = raw ? JSON.parse(raw) : {} } catch { data = {} }
  if (!res.ok) {
    const message = data?.error?.message || data?.message || data?.detail || res.statusText || `HTTP ${res.status}`
    throw providerError(provider, 502, `请求失败（${res.status}）：${String(message).slice(0, 300)}`)
  }
  return data
}
function reason(message: string) { return message }

function normalizeBase(base: string) {
  return base.replace(/\/+$/, '')
}

function buildLlmConfig(id: string, env: Env) {
  if (id === 'openai') {
    const key = env.TEMPO_LLM_API_KEY || env.OPENAI_API_KEY
    return {
      provider: 'openai', base: env.TEMPO_OPENAI_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      model: env.TEMPO_LLM_MODEL || env.TEMPO_OPENAI_MODEL || env.OPENAI_MODEL || 'gpt-4o-mini',
      key, label: 'OpenAI', reason: configured(key) ? undefined : '缺少 OPENAI_API_KEY'
    }
  }
  if (id === 'deepseek') {
    const key = env.TEMPO_LLM_API_KEY || env.DEEPSEEK_API_KEY
    return {
      provider: 'deepseek', base: env.TEMPO_DEEPSEEK_BASE_URL || env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      model: env.TEMPO_LLM_MODEL || env.TEMPO_DEEPSEEK_MODEL || env.DEEPSEEK_MODEL || 'deepseek-chat',
      key, label: 'DeepSeek', reason: configured(key) ? undefined : '缺少 DEEPSEEK_API_KEY'
    }
  }
  if (id === 'volcengine' || id === 'ark') {
    const key = env.TEMPO_LLM_API_KEY || env.ARK_API_KEY || env.VOLCENGINE_API_KEY
    const model = env.TEMPO_LLM_MODEL || env.ARK_MODEL || env.TEMPO_ARK_MODEL || env.VOLCENGINE_MODEL || ''
    return {
      provider: 'volcengine', base: env.TEMPO_ARK_BASE_URL || env.ARK_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3',
      model, key, label: '火山方舟',
      reason: !configured(model) ? '缺少 ARK_MODEL（方舟接入点或模型 ID）' : !configured(key) ? '缺少 ARK_API_KEY' : undefined
    }
  }
  if (id === 'openai-compatible' || id === 'compatible') {
    const key = env.TEMPO_LLM_API_KEY || env.TEMPO_COMPAT_API_KEY || env.OPENAI_COMPATIBLE_API_KEY
    const base = env.TEMPO_COMPAT_BASE_URL || env.OPENAI_COMPATIBLE_BASE_URL || ''
    const model = env.TEMPO_LLM_MODEL || env.TEMPO_COMPAT_MODEL || env.OPENAI_COMPATIBLE_MODEL || ''
    return {
      provider: 'openai-compatible', base, model, key, label: 'OpenAI 兼容服务',
      reason: !configured(base) ? '缺少 TEMPO_COMPAT_BASE_URL' : !configured(model) ? '缺少 TEMPO_COMPAT_MODEL' : undefined
    }
  }
  throw providerError(id, 400, `不支持的 LLM 供应商 ${id}`, 'provider_config')
}

export function createLlmProvider(id: string, env: Env = process.env, fetchImpl: FetchImpl = fetch): LlmProvider {
  const config = buildLlmConfig(id, env)
  const available = !config.reason
  return {
    capability: 'llm', id: config.provider, model: config.model, available, reason: config.reason,
    describe() {
      return {capability: 'llm', id: config.provider, model: config.model, available, ...(config.reason ? {reason: config.reason} : {})}
    },
    async chat(messages, options = {}) {
      if (!available) throw unavailable(config.provider, config.reason || '供应商不可用')
      const body: any = {
        model: config.model,
        messages: messages.map(message => {
          const item: any = {role: message.role, content: message.content ?? ''}
          if (message.tool_calls?.length) item.tool_calls = message.tool_calls
          if (message.tool_call_id) item.tool_call_id = message.tool_call_id
          if (message.name) item.name = message.name
          return item
        }),
        temperature: 0.2,
        stream: false
      }
      if (options.tools?.length) {
        body.tools = options.tools
        body.tool_choice = 'auto'
      }
      let res: Response
      try {
        res = await fetchImpl(endpoint(config.base, 'chat/completions'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.key || 'local'}`,
            'x-provider': config.provider
          },
          body: JSON.stringify(body),
          signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(Number(env.TEMPO_LLM_TIMEOUT_MS) || 60000)])
            : AbortSignal.timeout(Number(env.TEMPO_LLM_TIMEOUT_MS) || 60000)
        })
      } catch (error: any) {
        throw providerError(config.provider, 502, `连接失败：${error?.message || '网络错误'}`)
      }
      const data = await readJson(res, config.provider)
      const message = data?.choices?.[0]?.message
      if (!message) throw providerError(config.provider, 502, '返回内容缺少 choices[0].message')
      const toolCalls: LlmToolCall[] = Array.isArray(message.tool_calls) ? message.tool_calls : []
      let content = message.content
      if (Array.isArray(content)) content = content.map((part: any) => part?.text ?? '').join('')
      return {content: typeof content === 'string' ? content : '', toolCalls, model: data.model || config.model}
    }
  }
}

function buildEmbeddingConfig(id: string, env: Env) {
  if (id === 'ollama') {
    const base = env.TEMPO_OLLAMA_URL || env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434'
    const model = env.TEMPO_EMBED_MODEL || env.OLLAMA_EMBED_MODEL || 'bge-m3'
    const dimension = Number(env.TEMPO_EMBED_DIM || env.OLLAMA_EMBED_DIM || 1024)
    return {provider: 'ollama', base, model, key: undefined, dimension, reason: Number.isSafeInteger(dimension) && dimension > 0 ? undefined : '向量维度无效'}
  }
  if (id === 'openai' || id === 'openai-compatible' || id === 'compatible') {
    const compatible = id !== 'openai'
    const key = compatible
      ? (env.TEMPO_EMBED_API_KEY || env.TEMPO_COMPAT_API_KEY || env.OPENAI_COMPATIBLE_API_KEY)
      : (env.TEMPO_EMBED_API_KEY || env.OPENAI_API_KEY)
    const base = compatible
      ? (env.TEMPO_COMPAT_BASE_URL || env.OPENAI_COMPATIBLE_BASE_URL || '')
      : (env.TEMPO_EMBED_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1')
    const model = env.TEMPO_EMBED_MODEL || (compatible ? env.TEMPO_COMPAT_MODEL : env.OPENAI_EMBED_MODEL) || 'text-embedding-3-small'
    const dimension = Number(env.TEMPO_EMBED_DIM || env.OPENAI_EMBED_DIM || (compatible ? 1024 : 1536))
    return {
      provider: compatible ? 'openai-compatible' : 'openai', base, key, model, dimension,
      reason: !configured(base) ? '缺少 Embedding 服务地址'
        : (!compatible && !configured(key)) ? '缺少 OPENAI_API_KEY 或 TEMPO_EMBED_API_KEY'
        : !Number.isSafeInteger(dimension) || dimension < 1 ? '向量维度无效' : undefined
    }
  }
  throw providerError(id, 400, `不支持的 Embedding 供应商 ${id}`, 'provider_config')
}

export function createEmbeddingProvider(id: string, env: Env = process.env, fetchImpl: FetchImpl = fetch): EmbeddingProvider {
  const config = buildEmbeddingConfig(id, env)
  const available = !config.reason
  return {
    capability: 'embedding', id: config.provider, model: config.model, dimension: config.dimension, available, reason: config.reason,
    describe() {
      return {capability: 'embedding', id: config.provider, model: config.model, available, ...(config.reason ? {reason: config.reason} : {})}
    },
    async embed(texts) {
      if (!available) throw unavailable(config.provider, config.reason || '供应商不可用')
      if (!texts.length) return []
      let res: Response
      if (config.provider === 'ollama') {
        try {
          res = await fetchImpl(endpoint(config.base, 'api/embed'), {
            method: 'POST', headers: {'content-type': 'application/json'},
            body: JSON.stringify({model: config.model, input: texts}),
            signal: AbortSignal.timeout(Number(env.TEMPO_EMBED_TIMEOUT_MS) || 60000)
          })
        } catch (error: any) {
          throw providerError('ollama', 502, `无法连接本地 Ollama（${config.base}）：${error?.message || '网络错误'}`)
        }
        const data = await readJson(res, 'ollama')
        const embeddings = data?.embeddings ?? (data?.embedding ? [data.embedding] : null)
        if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
          throw providerError('ollama', 502, 'Ollama 返回的向量数量不匹配')
        }
        for (const vector of embeddings) {
          if (!Array.isArray(vector) || vector.length !== config.dimension) {
            throw providerError('ollama', 502, `Ollama 返回了 ${vector?.length ?? 0} 维向量，配置是 ${config.dimension} 维；请统一 TEMPO_EMBED_DIM 并重建索引`)
          }
        }
        return embeddings
      }
      try {
        res = await fetchImpl(endpoint(config.base, 'embeddings'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(config.key ? {authorization: `Bearer ${config.key}`} : {})
          },
          body: JSON.stringify({model: config.model, input: texts}),
          signal: AbortSignal.timeout(Number(env.TEMPO_EMBED_TIMEOUT_MS) || 60000)
        })
      } catch (error: any) {
        throw providerError(config.provider, 502, `连接失败：${error?.message || '网络错误'}`)
      }
      const data = await readJson(res, config.provider)
      const items = data?.data
      if (!Array.isArray(items) || items.length !== texts.length) {
        throw providerError(config.provider, 502, 'Embedding 返回的向量数量不匹配')
      }
      const embeddings = [...items].sort((a: any, b: any) => Number(a.index) - Number(b.index)).map((item: any) => item.embedding)
      for (const vector of embeddings) {
        if (!Array.isArray(vector) || vector.length !== config.dimension) {
          throw providerError(config.provider, 502, `Embedding 返回了 ${vector?.length ?? 0} 维向量，配置是 ${config.dimension} 维；请统一 TEMPO_EMBED_DIM`)
        }
      }
      return embeddings
    }
  }
}

function buildSpeechConfig(capability: 'stt' | 'tts', id: string, env: Env) {
  const upper = capability.toUpperCase()
  if (id === 'openai' || id === 'openai-compatible' || id === 'compatible') {
    const compatible = id !== 'openai'
    const key = env[`TEMPO_${upper}_API_KEY`] || (compatible ? env.TEMPO_COMPAT_API_KEY : env.OPENAI_API_KEY)
    const base = env[`TEMPO_${upper}_BASE_URL`]
      || (compatible ? env.TEMPO_COMPAT_BASE_URL : env.OPENAI_BASE_URL)
      || (compatible ? '' : 'https://api.openai.com/v1')
    const model = env[`TEMPO_${upper}_MODEL`]
      || (capability === 'stt' ? env.TEMPO_STT_MODEL : env.TEMPO_TTS_MODEL)
      || (capability === 'stt' ? 'gpt-4o-mini-transcribe' : 'gpt-4o-mini-tts')
    const voice = env.TEMPO_TTS_VOICE || 'alloy'
    const reason = compatible && !configured(base)
      ? '缺少 TEMPO_COMPAT_BASE_URL'
      : !configured(key) ? (compatible ? '缺少 TEMPO_COMPAT_API_KEY' : '缺少 OPENAI_API_KEY') : undefined
    return {provider: compatible ? 'openai-compatible' : 'openai', base, key, model, voice, reason}
  }
  if (capability === 'stt' && (id === 'volcengine' || id === 'volcano')) {
    const appId = env.VOLC_STT_APP_ID || env.VOLC_APP_ID
    const token = env.VOLC_STT_TOKEN || env.VOLC_ACCESS_TOKEN || env.VOLC_TOKEN
    const model = env.VOLC_STT_MODEL || 'bigmodel'
    return {
      provider: 'volcengine', base: env.VOLC_STT_BASE_URL || 'https://openspeech.bytedance.com',
      appId, token, model, resourceId: env.VOLC_STT_RESOURCE_ID || 'volc.bigasr.auc_turbo',
      reason: !configured(appId) || !configured(token) ? '缺少 VOLC_STT_APP_ID / VOLC_STT_TOKEN' : undefined
    }
  }
  if (capability === 'tts' && (id === 'volcengine' || id === 'volcano')) {
    const appId = env.VOLC_TTS_APP_ID || env.VOLC_APP_ID
    const token = env.VOLC_TTS_TOKEN || env.VOLC_ACCESS_TOKEN || env.VOLC_TOKEN
    const cluster = env.VOLC_TTS_CLUSTER || 'volcano_tts'
    const voice = env.VOLC_TTS_VOICE || 'zh_female_shuangkuaisisi_moon_bigtts'
    return {
      provider: 'volcengine', base: env.VOLC_TTS_BASE_URL || 'https://openspeech.bytedance.com',
      appId, token, cluster, model: voice, voice,
      reason: !configured(appId) || !configured(token) ? '缺少 VOLC_TTS_APP_ID / VOLC_TTS_TOKEN' : undefined
    }
  }
  throw providerError(id, 400, `不支持的 ${capability.toUpperCase()} 供应商 ${id}`, 'provider_config')
}

export function createSttProvider(id: string, env: Env = process.env, fetchImpl: FetchImpl = fetch): SpeechToTextProvider {
  if (id === 'none') {
    return {
      capability: 'stt', id: 'none', model: '', available: false, reason: '语音入口已关闭',
      describe: () => ({capability: 'stt', id: 'none', model: '', available: false, reason: '语音入口已关闭'}),
      async transcribe() { throw unavailable('none', '语音入口已关闭') }
    }
  }
  const config = buildSpeechConfig('stt', id, env)
  const available = !config.reason
  return {
    capability: 'stt', id: config.provider, model: config.model, available, reason: config.reason,
    apiKey: config.key, baseUrl: config.base,
    describe: () => ({capability: 'stt', id: config.provider, model: config.model, available, ...(config.reason ? {reason: config.reason} : {})}),
    async transcribe(audio, options = {}) {
      if (!available) throw unavailable(config.provider, config.reason || '供应商不可用')
      const mimeType = options.mimeType || 'audio/webm'
      if (config.provider === 'volcengine') {
        const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('mp3') ? 'mp3' : mimeType.includes('ogg') ? 'ogg' : 'webm'
        let res: Response
        try {
          res = await fetchImpl(endpoint(config.base, 'api/v3/auc/bigmodel/recognize/flash'), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'X-Api-App-Key': config.appId || '',
              'X-Api-Access-Key': config.token || '',
              'X-Api-Resource-Id': config.resourceId || '',
              'X-Api-Request-Id': randomUUID()
            },
            body: JSON.stringify({
              user: {uid: 'tempo'},
              audio: {format: ext, data: Buffer.from(audio).toString('base64')},
              request: {model_name: config.model, enable_itn: true, enable_punc: true}
            }),
            signal: AbortSignal.timeout(Number(env.TEMPO_STT_TIMEOUT_MS) || 90000)
          })
        } catch (error: any) {
          throw providerError('volcengine', 502, `连接失败：${error?.message || '网络错误'}`)
        }
        const data = await readJson(res, 'volcengine')
        const text = data?.result?.text
          ?? (Array.isArray(data?.result?.utterances) ? data.result.utterances.map((item: any) => item?.text ?? '').join('') : '')
          ?? data?.text
        if (typeof text !== 'string') throw providerError('volcengine', 502, '语音识别返回中缺少文字')
        return text.trim()
      }
      const form = new FormData()
      const file = new Blob([audio], {type: mimeType})
      const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('mp3') ? 'mp3' : mimeType.includes('ogg') ? 'ogg' : 'webm'
      form.append('file', file, `audio.${ext}`)
      form.append('model', config.model)
      let res: Response
      try {
        res = await fetchImpl(endpoint(config.base!, 'audio/transcriptions'), {
          method: 'POST', headers: {authorization: `Bearer ${config.key || 'local'}`}, body: form,
          signal: AbortSignal.timeout(Number(env.TEMPO_STT_TIMEOUT_MS) || 90000)
        })
      } catch (error: any) {
        throw providerError(config.provider, 502, `连接失败：${error?.message || '网络错误'}`)
      }
      const data = await readJson(res, config.provider)
      if (typeof data?.text !== 'string') throw providerError(config.provider, 502, '语音识别返回中缺少 text')
      return data.text.trim()
    }
  }
}

export function createTtsProvider(id: string, env: Env = process.env, fetchImpl: FetchImpl = fetch): TextToSpeechProvider {
  if (id === 'none') {
    return {
      capability: 'tts', id: 'none', model: '', available: false, reason: '语音入口已关闭',
      describe: () => ({capability: 'tts', id: 'none', model: '', available: false, reason: '语音入口已关闭'}),
      async synthesize() { throw unavailable('none', '语音入口已关闭') }
    }
  }
  const config = buildSpeechConfig('tts', id, env)
  const available = !config.reason
  const voices = config.provider === 'openai' || config.provider === 'openai-compatible'
    ? ['coral', 'alloy', 'onyx']
    : [config.voice]
  return {
    capability: 'tts', id: config.provider, model: config.model, available, reason: config.reason,
    apiKey: config.key, baseUrl: config.base,
    describe: () => ({capability: 'tts', id: config.provider, model: config.model, available, voices, ...(config.reason ? {reason: config.reason} : {})}),
    async synthesize(text, options = {}) {
      if (!available) throw unavailable(config.provider, config.reason || '供应商不可用')
      const input = text.trim()
      if (!input) throw providerError(config.provider, 400, '要合成的文字不能为空')
      if (input.length > 2000) throw providerError(config.provider, 400, '单次语音合成不能超过 2000 字')
      if (config.provider === 'volcengine') {
        const format = options.format || (env.VOLC_TTS_ENCODING === 'pcm' ? 'pcm' : 'mp3')
        const reqid = randomUUID()
        let res: Response
        try {
          res = await fetchImpl(endpoint(config.base!, 'api/v1/tts'), {
            method: 'POST',
            headers: {'content-type': 'application/json', authorization: `Bearer;${config.token || ''}`},
            body: JSON.stringify({
              app: {appid: config.appId, token: config.token, cluster: config.cluster},
              user: {uid: 'tempo'},
              audio: {voice_type: options.voice || config.voice, encoding: format, rate: 24000},
              request: {reqid, text: input, operation: 'query'}
            }),
            signal: AbortSignal.timeout(Number(env.TEMPO_TTS_TIMEOUT_MS) || 60000)
          })
        } catch (error: any) {
          throw providerError('volcengine', 502, `连接失败：${error?.message || '网络错误'}`)
        }
        const data = await readJson(res, 'volcengine')
        if (typeof data?.data !== 'string' || data.data.length === 0) {
          throw providerError('volcengine', 502, `语音合成失败：${data?.message || data?.code || '没有音频数据'}`)
        }
        return {audio: new Uint8Array(Buffer.from(data.data, 'base64')), mimeType: format === 'pcm' ? 'audio/pcm' : 'audio/mpeg'}
      }
      const format = options.format || env.TEMPO_TTS_FORMAT || 'mp3'
      let res: Response
      try {
        res = await fetchImpl(endpoint(config.base!, 'audio/speech'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: format === 'pcm' ? 'audio/pcm' : 'audio/mpeg',
            authorization: `Bearer ${config.key || 'local'}`
          },
          body: JSON.stringify({
            model: config.model,
            voice: options.voice || env.TEMPO_TTS_VOICE || 'alloy',
            input,
            response_format: format
          }),
          signal: AbortSignal.timeout(Number(env.TEMPO_TTS_TIMEOUT_MS) || 60000)
        })
      } catch (error: any) {
        throw providerError(config.provider, 502, `连接失败：${error?.message || '网络错误'}`)
      }
      if (!res.ok) {
        const raw = await res.text().catch(() => '')
        throw providerError(config.provider, 502, `语音合成失败（${res.status}）：${raw.slice(0, 200) || res.statusText}`)
      }
      const audio = new Uint8Array(await res.arrayBuffer())
      if (!audio.byteLength) throw providerError(config.provider, 502, '语音合成返回空音频')
      return {audio, mimeType: format === 'pcm' ? 'audio/pcm' : res.headers.get('content-type')?.split(';')[0] || 'audio/mpeg'}
    },
    ...(config.provider === 'volcengine' ? {} : {
      async streamSynthesize(text, options = {}) {
        if (!available) throw unavailable(config.provider, config.reason || '供应商不可用')
        const input = text.trim()
        if (!input) throw providerError(config.provider, 400, '要合成的文字不能为空')
        if (input.length > 2000) throw providerError(config.provider, 400, '单次语音合成不能超过 2000 字')
        const format = options.format || env.TEMPO_TTS_FORMAT || 'mp3'
        const timeout = AbortSignal.timeout(Number(env.TEMPO_TTS_TIMEOUT_MS) || 60000)
        let res: Response
        try {
          res = await fetchImpl(endpoint(config.base!, 'audio/speech'), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: format === 'pcm' ? 'audio/pcm' : 'audio/mpeg',
              authorization: `Bearer ${config.key || 'local'}`
            },
            body: JSON.stringify({
              model: config.model,
              voice: options.voice || env.TEMPO_TTS_VOICE || 'alloy',
              input,
              response_format: format
            }),
            signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
          })
        } catch (error: any) {
          if (options.signal?.aborted) throw error
          throw providerError(config.provider, 502, `连接失败：${error?.message || '网络错误'}`)
        }
        if (!res.ok) {
          const raw = await res.text().catch(() => '')
          throw providerError(config.provider, 502, `语音合成失败（${res.status}）：${raw.slice(0, 200) || res.statusText}`)
        }
        if (!res.body) throw providerError(config.provider, 502, '语音合成返回空音频')
        return {audio: res.body, mimeType: format === 'pcm' ? 'audio/pcm' : res.headers.get('content-type')?.split(';')[0] || 'audio/mpeg'}
      }
    })
  }
}

export function createProviderRegistry(env: Env = process.env, fetchImpl: FetchImpl = fetch): ProviderRegistry {
  const llmId = env.TEMPO_LLM_PROVIDER
    || (configured(env.DEEPSEEK_API_KEY) ? 'deepseek' : configured(env.OPENAI_API_KEY) ? 'openai' : configured(env.ARK_API_KEY) ? 'volcengine' : 'openai')
  const embeddingId = env.TEMPO_EMBED_PROVIDER || 'ollama'
  const sttId = env.TEMPO_STT_PROVIDER || (configured(env.OPENAI_API_KEY) ? 'openai' : configured(env.VOLC_STT_APP_ID || env.VOLC_APP_ID) ? 'volcengine' : 'none')
  const ttsId = env.TEMPO_TTS_PROVIDER || (configured(env.OPENAI_API_KEY) ? 'openai' : configured(env.VOLC_TTS_APP_ID || env.VOLC_APP_ID) ? 'volcengine' : 'none')
  const llm = createLlmProvider(llmId, env, fetchImpl)
  const embedding = createEmbeddingProvider(embeddingId, env, fetchImpl)
  const stt = createSttProvider(sttId, env, fetchImpl)
  const tts = createTtsProvider(ttsId, env, fetchImpl)
  return {llm, embedding, stt, tts, describe: () => [llm.describe(), embedding.describe(), stt.describe(), tts.describe()]}
}

export const DEFAULT_EMBEDDING_DIMENSION = 1024
export const PROVIDER_ENV_KEYS = [
  'TEMPO_LLM_PROVIDER', 'TEMPO_EMBED_PROVIDER', 'TEMPO_STT_PROVIDER', 'TEMPO_TTS_PROVIDER',
  'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ARK_API_KEY',
  'VOLC_STT_APP_ID', 'VOLC_STT_TOKEN', 'VOLC_TTS_APP_ID', 'VOLC_TTS_TOKEN'
]
export const PROVIDER_HELP = {
  llm: 'OpenAI / DeepSeek / 火山方舟 / OpenAI 兼容',
  embedding: '本地 Ollama bge-m3 / OpenAI / OpenAI 兼容',
  stt: 'OpenAI / 火山大模型语音识别 / 关闭',
  tts: 'OpenAI / 火山语音合成 / 关闭'
}
export {reason, normalizeBase}
