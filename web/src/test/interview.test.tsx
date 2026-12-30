import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { useInterview } from '../hooks/useInterview'
import { chat, synthesize } from '../lib/api'

vi.mock('../lib/api', () => ({ chat: vi.fn(), synthesize: vi.fn() }))
const microphone = vi.hoisted(() => ({
  prepare: vi.fn(async () => {}),
  inputs: [] as Array<{
    callbacks: { onListening(value: boolean): void; onInterim(text: string): void; onFinal(text: string, endedAt: number): void; onFinalizing(value: boolean): void; onError(message: string): void }
    resume: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>
  }>,
}))
vi.mock('../lib/automaticSpeech', () => ({ AutomaticSpeechInput: class {
  constructor(public callbacks: typeof microphone.inputs[number]['callbacks']) { microphone.inputs.push(this) }
  prepare = microphone.prepare
  resume = vi.fn(() => this.callbacks.onListening(true))
  pause = vi.fn(() => { this.callbacks.onListening(false); this.callbacks.onFinalizing(false) })
  dispose = vi.fn(() => this.pause())
} }))
beforeEach(() => {
  microphone.inputs.length = 0
  microphone.prepare.mockResolvedValue(undefined)
  vi.mocked(chat).mockReset().mockResolvedValue({ reply: '可以一句话回答。也可以把需要的意思多说清楚。再补一个自然的解释。', requestId: 'test', llmMs: 20 })
  vi.mocked(synthesize).mockReset().mockResolvedValue({ pcm: new ArrayBuffer(3200), durationMs: 100, ttsMs: 20, convertMs: 1 })
})
function setup() {
  const playAudio = vi.fn()
  const getAudioTime = vi.fn(() => 0)
  const interrupt = vi.fn()
  return { ...renderHook(({ connected, conversation }) => useInterview({ connected, conversation, playAudio, getAudioTime, interrupt }), { initialProps: { connected: true, conversation: 'idle' } }), playAudio, getAudioTime, interrupt }
}

it('runs text through the model and TTS, then waits for playback to finish', async () => {
  const { result, rerender, playAudio } = setup()
  act(() => { result.current.submit('你怎么理解这个选择？') })
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(result.current.messages).toHaveLength(2)
  expect(result.current.messages[1].text).toContain('再补一个')
  expect(result.current.busy).toBe(true)
  rerender({ connected: true, conversation: 'playing' })
  expect(result.current.stage).toBe('speaking')
  expect(result.current.subtitle).toBe('可以一句话回答。')
  rerender({ connected: true, conversation: 'idle' })
  expect(result.current.busy).toBe(false)
})

it('retries failed TTS without generating a second model reply or duplicate message', async () => {
  vi.mocked(synthesize).mockRejectedValueOnce(new Error('TTS failed'))
  const { result } = setup()
  act(() => { result.current.submit('问题') })
  await waitFor(() => expect(result.current.error).toBe('TTS failed'))
  act(() => result.current.retry())
  await waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2))
  expect(chat).toHaveBeenCalledOnce()
  expect(result.current.messages).toHaveLength(2)
})

it('plays the opening early and follows both audio segments with full-stop-delimited subtitles', async () => {
  const firstLine = '我一直记得那些一起认真准备演出的日子，后来也常常想起。'
  const secondLine = '你问我遗憾吗？我想还是有一点。'
  const opening = `${firstLine}。 ${secondLine}`
  const tail = '过去的好也都算数'
  let finishReply!: (value: Awaited<ReturnType<typeof chat>>) => void
  vi.mocked(chat).mockImplementationOnce((_session, _request, _text, _signal, onOpening) => {
    onOpening?.(opening)
    return new Promise((resolve) => { finishReply = resolve })
  })
  const { result, rerender, playAudio, getAudioTime } = setup()
  act(() => result.current.submit('问题'))
  await waitFor(() => expect(playAudio).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), false))
  expect(result.current.messages).toHaveLength(1)
  expect(result.current.subtitle).toBe('')
  vi.useFakeTimers()
  try {
    rerender({ connected: true, conversation: 'playing' })
    expect(result.current.subtitle).toBe(firstLine)
    getAudioTime.mockReturnValue(0.09)
    act(() => vi.advanceTimersByTime(50))
    expect(result.current.subtitle).toBe(secondLine)
    await act(async () => finishReply({ reply: opening + tail, requestId: 'test', llmMs: 1000 }))
    expect(synthesize).toHaveBeenNthCalledWith(1, opening, expect.any(AbortSignal))
    expect(synthesize).toHaveBeenNthCalledWith(2, tail, expect.any(AbortSignal))
    expect(playAudio).toHaveBeenNthCalledWith(2, expect.any(ArrayBuffer), true)
    expect(result.current.messages[1].text).toBe(opening + tail)
    getAudioTime.mockReturnValue(0.11)
    act(() => vi.advanceTimersByTime(50))
    expect(result.current.subtitle).toBe(`${tail}。`)
    rerender({ connected: true, conversation: 'idle' })
    expect(result.current.busy).toBe(false)
    expect(result.current.subtitle).toBe('')
  } finally {
    vi.useRealTimers()
  }
})

it('resumes listening after a failed question and still accepts the next one', async () => {
  vi.mocked(chat).mockRejectedValueOnce(new Error('模型服务当前请求受限'))
  const { result, playAudio } = setup()
  act(() => result.current.enableAutomatic())
  await waitFor(() => expect(result.current.listening).toBe(true))
  const input = microphone.inputs[0]
  act(() => input.callbacks.onFinal('第一个问题', performance.now()))
  await waitFor(() => expect(result.current.error).toMatch('请求受限'))
  expect(result.current.listening).toBe(true)
  act(() => input.callbacks.onFinal('第二个问题', performance.now()))
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(result.current.error).toBeNull()
  expect(chat).toHaveBeenCalledTimes(2)
})

it('ignores repeat submissions while a question is in flight', async () => {
  const { result, playAudio } = setup()
  act(() => { result.current.submit('问题一'); result.current.submit('问题二') })
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(chat).toHaveBeenCalledOnce()
  expect(result.current.messages.filter((item) => item.role === 'user')).toHaveLength(1)
})

it('does not play a late reply after disconnection', async () => {
  let release!: (value: Awaited<ReturnType<typeof chat>>) => void
  vi.mocked(chat).mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
  const { result, rerender, playAudio } = setup()
  act(() => { result.current.submit('问题') })
  rerender({ connected: false, conversation: 'idle' })
  await act(async () => { release({ reply: '迟到的回复。', requestId: 'test', llmMs: 1 }) })
  expect(playAudio).not.toHaveBeenCalled()
  expect(synthesize).not.toHaveBeenCalled()
})

it('tests speech without using the language model', async () => {
  const { result, playAudio } = setup()
  act(() => result.current.testVoice())
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(chat).not.toHaveBeenCalled()
  expect(result.current.messages[0].test).toBe(true)
})

it('arms the microphone from the start action and listens during and after playback', async () => {
  const playAudio = vi.fn()
  const { result, rerender } = renderHook(({ connected, conversation }) => useInterview({ connected, conversation, playAudio, getAudioTime: () => 0, interrupt: vi.fn() }), { initialProps: { connected: false, conversation: 'idle' } })
  act(() => result.current.enableAutomatic())
  expect(microphone.prepare).toHaveBeenCalledOnce()
  await waitFor(() => expect(result.current.microphoneReady).toBe(true))
  const input = microphone.inputs[0]
  expect(input.resume).not.toHaveBeenCalled()
  rerender({ connected: true, conversation: 'idle' })
  expect(result.current.listening).toBe(true)
  act(() => input.callbacks.onFinal('第一个问题', performance.now() - 1000))
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  expect(result.current.listening).toBe(false)
  rerender({ connected: true, conversation: 'playing' })
  expect(result.current.listening).toBe(true)
  rerender({ connected: true, conversation: 'idle' })
  expect(result.current.listening).toBe(true)
  act(() => input.callbacks.onFinal('第二个问题', performance.now() - 1000))
  await waitFor(() => expect(playAudio).toHaveBeenCalledTimes(2))
  expect(vi.mocked(chat).mock.calls[0][0]).toBe(vi.mocked(chat).mock.calls[1][0])
  expect(result.current.messages.filter((item) => item.role === 'user')).toHaveLength(2)
})

it('cuts off a streamed answer at seven recognized characters and submits the whole interruption after acknowledgement', async () => {
  const opening = '先从当时的感受说起。'
  const tail = '接下来还有很长一段。'
  const question = '我想问个新问题，你当时在想什么？'
  let finishTail!: (audio: Awaited<ReturnType<typeof synthesize>>) => void
  vi.mocked(chat).mockImplementationOnce(async (_session, requestId, _text, _signal, onOpening) => {
    onOpening?.(opening)
    return { reply: opening + tail, requestId, llmMs: 20 }
  })
  vi.mocked(synthesize).mockImplementationOnce(async () => ({ pcm: new ArrayBuffer(3200), durationMs: 100, ttsMs: 20, convertMs: 0 }))
    .mockImplementationOnce(() => new Promise((resolve) => { finishTail = resolve }))
  const { result, rerender, playAudio, interrupt } = setup()
  act(() => result.current.enableAutomatic())
  await waitFor(() => expect(result.current.listening).toBe(true))
  const input = microphone.inputs[0]
  act(() => input.callbacks.onFinal('第一个问题', performance.now()))
  await waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2))
  rerender({ connected: true, conversation: 'playing' })

  act(() => input.callbacks.onInterim('我想，问个问题？'))
  expect(interrupt).not.toHaveBeenCalled()
  act(() => input.callbacks.onInterim('我想问个新问题'))
  expect(interrupt).toHaveBeenCalledOnce()
  expect(chat).toHaveBeenCalledOnce()
  expect(vi.mocked(synthesize).mock.calls[1][1].aborted).toBe(true)

  rerender({ connected: true, conversation: 'idle' })
  await waitFor(() => expect(playAudio).toHaveBeenCalledTimes(2))
  expect(synthesize).toHaveBeenNthCalledWith(3, '嗯，你说', expect.any(AbortSignal))
  rerender({ connected: true, conversation: 'playing' })
  expect(result.current.subtitle).toBe('嗯，你说。')
  act(() => input.callbacks.onInterim(question))
  act(() => input.callbacks.onFinal(question, performance.now()))
  expect(interrupt).toHaveBeenCalledOnce()
  expect(chat).toHaveBeenCalledOnce()
  await act(async () => finishTail({ pcm: new ArrayBuffer(6400), durationMs: 200, ttsMs: 20, convertMs: 0 }))
  expect(playAudio).toHaveBeenCalledTimes(2)

  rerender({ connected: true, conversation: 'idle' })
  await waitFor(() => expect(playAudio).toHaveBeenCalledTimes(3))
  expect(chat).toHaveBeenLastCalledWith(vi.mocked(chat).mock.calls[0][0], expect.any(String), question, expect.any(AbortSignal), expect.any(Function))
})

it('continues playback after a short utterance and accepts an interruption first recognized at finalization', async () => {
  const { result, rerender, playAudio, interrupt } = setup()
  act(() => result.current.enableAutomatic())
  await waitFor(() => expect(result.current.listening).toBe(true))
  const input = microphone.inputs[0]
  act(() => input.callbacks.onFinal('第一个问题', performance.now()))
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  rerender({ connected: true, conversation: 'playing' })
  act(() => input.callbacks.onFinal('我想，问个问题？', performance.now()))
  expect(interrupt).not.toHaveBeenCalled()
  expect(chat).toHaveBeenCalledOnce()
  expect(result.current.stage).toBe('speaking')

  act(() => input.callbacks.onFinal('我想问个新问题', performance.now()))
  expect(interrupt).toHaveBeenCalledOnce()
  rerender({ connected: true, conversation: 'idle' })
  await waitFor(() => expect(playAudio).toHaveBeenCalledTimes(2))
  expect(synthesize).toHaveBeenLastCalledWith('嗯，你说', expect.any(AbortSignal))
  act(() => result.current.end())
  rerender({ connected: true, conversation: 'idle' })
  expect(chat).toHaveBeenCalledOnce()
})

it('honors a manual listening pause after the current answer', async () => {
  const { result, rerender, playAudio } = setup()
  act(() => result.current.enableAutomatic())
  await waitFor(() => expect(result.current.listening).toBe(true))
  const input = microphone.inputs[0]
  act(() => input.callbacks.onFinal('问题', performance.now()))
  await waitFor(() => expect(playAudio).toHaveBeenCalledOnce())
  act(() => result.current.pauseAutomatic())
  rerender({ connected: true, conversation: 'playing' })
  rerender({ connected: true, conversation: 'idle' })
  expect(result.current.automatic).toBe(false)
  expect(result.current.listening).toBe(false)
  expect(input.resume).toHaveBeenCalledOnce()
})

it('does not reopen the microphone after a late permission grant', async () => {
  let grant!: () => void
  microphone.prepare.mockImplementationOnce(() => new Promise<void>((resolve) => { grant = resolve }))
  const { result } = setup()
  act(() => result.current.enableAutomatic())
  act(() => result.current.end())
  await act(async () => grant())
  expect(result.current.automatic).toBe(false)
  expect(result.current.microphoneReady).toBe(false)
  expect(microphone.inputs[0].dispose).toHaveBeenCalledOnce()
  expect(microphone.inputs[0].resume).not.toHaveBeenCalled()
})
