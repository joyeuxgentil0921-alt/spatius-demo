import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AutomaticSpeechInput, MicrophoneMonitor, SilenceDetector, SILENCE_MS } from '../lib/automaticSpeech'
import type { ActivityMonitor } from '../lib/automaticSpeech'

let native: FakeRecognition
class FakeRecognition {
  lang = ''
  continuous = false
  interimResults = false
  onresult?: (event: unknown) => void
  onerror?: (event: { error: string }) => void
  onend?: () => void
  onspeechend?: () => void
  start = vi.fn()
  stop = vi.fn(() => this.onend?.())
  abort = vi.fn()
  constructor() { native = this }
}

class Monitor implements ActivityMonitor {
  audioTrack = { kind: 'audio', readyState: 'live' } as MediaStreamTrack
  sample?: (rms: number, now: number) => void
  prepare = vi.fn(async () => {})
  start = vi.fn((sample: (rms: number, now: number) => void) => { this.sample = sample })
  pause = vi.fn()
  dispose = vi.fn()
}
const callbacks = () => ({ onInterim: vi.fn(), onFinal: vi.fn(), onListening: vi.fn(), onFinalizing: vi.fn(), onNoTranscript: vi.fn(), onError: vi.fn() })
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('webkitSpeechRecognition', FakeRecognition) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('never submits initial silence, background noise, or a short click', () => {
  const detector = new SilenceDetector()
  for (let time = 0; time < 5000; time += 40) expect(detector.sample(0.002, time)).toBeNull()
  detector.sample(0.1, 5000)
  expect(detector.sample(0, 5040)).toBeNull()
  expect(detector.sample(0, 7000)).toBeNull()
})

it('ends the turn after 650 ms of silence and emits once', () => {
  const detector = new SilenceDetector()
  detector.sample(0.05, 0)
  detector.sample(0.05, 120)
  expect(detector.sample(0, 769)).toBeNull()
  expect(detector.sample(0, 770)).toBe(120)
  expect(detector.sample(0, 2120)).toBeNull()
})

it('keeps a brief pause inside the same question', () => {
  const detector = new SilenceDetector()
  detector.sample(0.05, 0)
  detector.sample(0.05, 120)
  expect(detector.sample(0, 660)).toBeNull()
  detector.sample(0.05, 720)
  expect(detector.sample(0, 1369)).toBeNull()
  expect(detector.sample(0, 1370)).toBe(720)
})

it('preserves clauses across native ASR restarts without submitting early', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  expect(native.continuous).toBe(true)
  expect(native.start).toHaveBeenCalledWith(monitor.audioTrack)
  native.onresult?.({ results: [{ isFinal: true, 0: { transcript: '前半句，' } }] })
  monitor.sample?.(0.05, 0)
  monitor.sample?.(0.05, 120)
  native.onend?.()
  expect(events.onFinal).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60)
  native.onresult?.({ results: [{ isFinal: false, 0: { transcript: '后半句。' } }] })
  monitor.sample?.(0, 120 + SILENCE_MS - 1)
  expect(events.onFinal).not.toHaveBeenCalled()
  monitor.sample?.(0, 120 + SILENCE_MS)
  expect(native.stop).toHaveBeenCalledOnce()
  expect(events.onFinal).toHaveBeenCalledExactlyOnceWith('前半句，后半句。', 120)
  input.dispose()
})

it('submits final text immediately even when the browser end event is delayed', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  native.stop.mockImplementation(() => {})
  native.onresult?.({ results: [{ isFinal: false, 0: { transcript: '一个问题' } }] })
  monitor.sample?.(0.05, 0)
  monitor.sample?.(0.05, 120)
  monitor.sample?.(0, 120 + SILENCE_MS)
  expect(events.onFinal).not.toHaveBeenCalled()
  native.onresult?.({ results: [{ isFinal: true, 0: { transcript: '一个完整的问题。' } }] })
  expect(events.onFinal).toHaveBeenCalledExactlyOnceWith('一个完整的问题。', 120)
  native.onend?.()
  await vi.advanceTimersByTimeAsync(2000)
  expect(events.onFinal).toHaveBeenCalledExactlyOnceWith('一个完整的问题。', 120)
  input.dispose()
})

it('keeps listening through native no-speech and temporary network errors', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  native.onerror?.({ error: 'no-speech' })
  native.onend?.()
  await vi.advanceTimersByTimeAsync(60)
  expect(events.onError).not.toHaveBeenCalled()
  expect(native.start).toHaveBeenCalledOnce()
  native.onerror?.({ error: 'network' })
  native.onend?.()
  await vi.advanceTimersByTimeAsync(250)
  expect(events.onError).not.toHaveBeenCalled()
  expect(native.start).toHaveBeenCalledOnce()
  native.onerror?.({ error: 'not-allowed' })
  expect(events.onError).toHaveBeenCalledOnce()
  expect(events.onListening).toHaveBeenLastCalledWith(false)
  expect(events.onFinal).not.toHaveBeenCalled()
  input.dispose()
})

it('cancels a pending finalization when paused', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  native.stop.mockImplementation(() => {})
  native.onresult?.({ results: [{ isFinal: true, 0: { transcript: '问题' } }] })
  monitor.sample?.(0.05, 0)
  monitor.sample?.(0.05, 120)
  monitor.sample?.(0, 120 + SILENCE_MS)
  input.dispose()
  await vi.advanceTimersByTimeAsync(2000)
  expect(events.onFinal).not.toHaveBeenCalled()
  expect(monitor.dispose).toHaveBeenCalledOnce()
})

it('submits the latest interim promptly when final recognition never arrives', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  native.stop.mockImplementation(() => {})
  monitor.sample?.(0.05, 0)
  monitor.sample?.(0.05, 120)
  native.onresult?.({ results: [{ isFinal: false, 0: { transcript: '你还好吗？' } }] })
  monitor.sample?.(0, 120 + SILENCE_MS)
  await vi.advanceTimersByTimeAsync(320)
  expect(events.onFinal).toHaveBeenCalledExactlyOnceWith('你还好吗？', 120)
  input.dispose()
})

it('gives a slow first transcript extra time and reports a turn with no words', async () => {
  const monitor = new Monitor()
  const events = callbacks()
  const input = new AutomaticSpeechInput(events, monitor)
  await input.prepare()
  input.resume()
  native.stop.mockImplementation(() => {})
  monitor.sample?.(0.05, 0)
  monitor.sample?.(0.05, 120)
  monitor.sample?.(0, 120 + SILENCE_MS)
  await vi.advanceTimersByTimeAsync(800)
  native.onresult?.({ results: [{ isFinal: true, 0: { transcript: '还想说什么？' } }] })
  expect(events.onFinal).toHaveBeenCalledExactlyOnceWith('还想说什么？', 120)
  input.resume()
  monitor.sample?.(0.05, 1300)
  monitor.sample?.(0.05, 1420)
  monitor.sample?.(0, 1420 + SILENCE_MS)
  expect(events.onNoTranscript).toHaveBeenCalledOnce()
  expect(events.onListening).toHaveBeenLastCalledWith(true)
  input.dispose()
})

it('releases a stream even if permission resolves after the session ends', async () => {
  let grant!: (stream: MediaStream) => void
  const stop = vi.fn()
  const close = vi.fn(async () => {})
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve }) } })
  vi.stubGlobal('AudioContext', class { state = 'running'; resume = vi.fn(async () => {}); close = close })
  const microphone = new MicrophoneMonitor()
  const preparing = microphone.prepare()
  microphone.dispose()
  grant({ getTracks: () => [{ stop }] } as unknown as MediaStream)
  await preparing
  expect(stop).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})
