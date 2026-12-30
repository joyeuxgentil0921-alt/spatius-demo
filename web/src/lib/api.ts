export interface SpatiusConfig {
  appId: string
  avatarId: string
  region: string
}

export interface SessionToken {
  sessionToken: string
  expiresAt: number
}

async function requestResponse(path: string, signal: AbortSignal, method: string, payload?: unknown, accept = 'application/json'): Promise<Response> {
  let response: Response
  try {
    response = await fetch(path, {
      method,
      signal,
      cache: 'no-store',
      headers: { Accept: accept, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('暂时无法连接服务，请确认本地后端已启动。')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail : '服务暂时不可用，请稍后重试。')
  }
  return response
}

async function request<T>(path: string, signal: AbortSignal, method = 'GET', payload?: unknown): Promise<T> {
  const response = await requestResponse(path, signal, method, payload)
  const body = await response.json().catch(() => null)
  if (!body) throw new Error('服务返回了无效数据，请检查本地后端。')
  return body as T
}

export async function getConfig(signal: AbortSignal): Promise<SpatiusConfig> {
  const config = await request<SpatiusConfig>('/api/config', signal)
  if (!config.appId || !config.avatarId || !config.region) {
    throw new Error('数字人配置不完整，请检查 server/.env。')
  }
  return config
}

export async function getSessionToken(signal: AbortSignal): Promise<SessionToken> {
  const token = await request<SessionToken>('/api/session-token', signal, 'POST')
  if (!token.sessionToken || !Number.isFinite(token.expiresAt)) {
    throw new Error('会话凭证无效，请重新加载。')
  }
  return token
}

export interface ChatReply { reply: string; requestId: string; llmMs: number }
export interface SpeechAudio { pcm: ArrayBuffer; durationMs: number; ttsMs: number; convertMs: number }

async function readChat(response: Response, onOpening: (text: string) => void): Promise<ChatReply> {
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) return response.json()
  const reader = response.body?.getReader()
  if (!reader) throw new Error('未收到模型回复，请重试本轮问题。')
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const event = JSON.parse(line)
        if (typeof event.error === 'string') throw new Error(event.error)
        if (typeof event.opening === 'string' && event.opening.trim()) onOpening(event.opening)
        if (event.result) return event.result
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  throw new Error('模型回复连接提前结束，请重试本轮问题。')
}

export async function chat(sessionId: string, requestId: string, text: string, signal: AbortSignal, onOpening?: (text: string) => void): Promise<ChatReply> {
  const response = await requestResponse('/api/chat', signal, 'POST', { sessionId, requestId, text }, onOpening ? 'application/x-ndjson' : undefined)
  const reply = onOpening ? await readChat(response, onOpening) : await response.json()
  if (typeof reply?.reply !== 'string' || !reply.reply.trim() || reply.requestId !== requestId) throw new Error('模型回复无效，请重试本轮问题。')
  return reply
}

export async function synthesize(text: string, signal: AbortSignal): Promise<SpeechAudio> {
  let response: Response
  try {
    response = await fetch('/api/tts', {
      method: 'POST', signal, cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/octet-stream' },
      body: JSON.stringify({ text }),
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('语音合成服务暂时无法连接，请重试播放。')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail : '语音合成失败，请重试播放。')
  }
  const pcm = await response.arrayBuffer()
  if (!response.headers.get('content-type')?.includes('application/octet-stream') || !pcm.byteLength || pcm.byteLength % 2) {
    throw new Error('语音数据格式无效，请重试播放。')
  }
  return {
    pcm, durationMs: pcm.byteLength / 32,
    ttsMs: Number(response.headers.get('X-TTS-Ms')) || 0,
    convertMs: Number(response.headers.get('X-Convert-Ms')) || 0,
  }
}
