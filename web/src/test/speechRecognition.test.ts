import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BrowserSpeechInput } from '../lib/speechRecognition'

let native: FakeRecognition
class FakeRecognition {
  lang = ''
  continuous = true
  interimResults = false
  onresult?: (event: unknown) => void
  onerror?: (event: { error: string }) => void
  onend?: () => void
  onspeechend?: () => void
  start = vi.fn()
  stop = vi.fn()
  abort = vi.fn()
  constructor() { native = this }
}
beforeEach(() => vi.stubGlobal('webkitSpeechRecognition', FakeRecognition))
afterEach(() => vi.unstubAllGlobals())
const callbacks = () => ({ onTranscript: vi.fn(), onEnd: vi.fn(), onError: vi.fn() })

it('reports Chinese interim and final text as soon as it is available', () => {
  const events = callbacks()
  const input = new BrowserSpeechInput(events)
  input.start()
  expect(native.lang).toBe('zh-CN')
  native.onresult?.({ results: [{ isFinal: false, 0: { transcript: '你怎么' } }] })
  expect(events.onTranscript).toHaveBeenLastCalledWith('你怎么', false)
  native.onresult?.({ results: [{ isFinal: true, 0: { transcript: '你怎么理解告别？' } }] })
  expect(events.onTranscript).toHaveBeenLastCalledWith('你怎么理解告别？', true)
  native.onend?.()
  native.onend?.()
  expect(events.onEnd).toHaveBeenCalledOnce()
})

it('reports denied permission and never sends a partial transcript', () => {
  const events = callbacks()
  new BrowserSpeechInput(events).start()
  native.onerror?.({ error: 'not-allowed' })
  native.onend?.()
  expect(events.onError).toHaveBeenCalledWith(expect.stringContaining('权限'), 'not-allowed')
  expect(events.onTranscript).not.toHaveBeenCalled()
})

it('releases recognition and ignores late callbacks after abort', () => {
  const events = callbacks()
  const input = new BrowserSpeechInput(events)
  input.start()
  const oldEnd = native.onend
  input.abort()
  oldEnd?.()
  expect(native.abort).toHaveBeenCalledOnce()
  expect(events.onTranscript).not.toHaveBeenCalled()
  expect(events.onEnd).not.toHaveBeenCalled()
})
