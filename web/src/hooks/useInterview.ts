import { useCallback, useEffect, useRef, useState } from 'react'
import { chat, synthesize } from '../lib/api'
import type { SpeechAudio } from '../lib/api'
import { speechSupported } from '../lib/speechRecognition'
import { AutomaticSpeechInput } from '../lib/automaticSpeech'

export type InterviewStage = 'idle' | 'thinking' | 'synthesizing' | 'waiting-audio' | 'speaking'
export interface InterviewMessage { id: string; role: 'user' | 'assistant'; text: string; test?: boolean }
interface Task { requestId: string; text: string; startedAt: number; reply?: string; audio?: SpeechAudio; test?: boolean; added?: boolean; acknowledgement?: boolean }
interface SubtitleCue { text: string; endMs: number }

const subtitleSegmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const INTERRUPTION_MIN_CHARACTERS = 7
const ACKNOWLEDGEMENT = '嗯，你说'

export function useInterview(options: {
  connected: boolean
  conversation: string
  playAudio(pcm: ArrayBuffer, end: boolean): void
  getAudioTime(): number
  interrupt(): void
}) {
  const latest = useRef(options)
  latest.current = options
  const [messages, setMessages] = useState<InterviewMessage[]>([])
  const [stage, setStage] = useState<InterviewStage>('idle')
  const stageRef = useRef<InterviewStage>('idle')
  const [subtitle, setSubtitle] = useState('')
  const subtitleCues = useRef<SubtitleCue[]>([])
  const [listening, setListening] = useState(false)
  const [automatic, setAutomatic] = useState(false)
  const [microphoneReady, setMicrophoneReady] = useState(false)
  const [microphoneError, setMicrophoneError] = useState<string | null>(null)
  const [microphoneNotice, setMicrophoneNotice] = useState<string | null>(null)
  const [finalizing, setFinalizing] = useState(false)
  const [interim, setInterim] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [latency, setLatency] = useState<number | null>(null)
  const [timings, setTimings] = useState<{ llmMs?: number; ttsMs?: number; convertMs?: number }>({})
  const sessionId = useRef(crypto.randomUUID())
  const task = useRef<Task | null>(null)
  const pendingQuestion = useRef<{ text: string; endedAt: number } | null>(null)
  const request = useRef<AbortController | null>(null)
  const recognition = useRef<AutomaticSpeechInput | null>(null)
  const microphoneVersion = useRef(0)
  const previousConnected = useRef(options.connected)
  const playbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sentLastAudio = useRef(false)
  const generation = useRef(0)
  const changeStage = useCallback((value: InterviewStage) => {
    if (value === 'idle') subtitleCues.current = []
    stageRef.current = value
    setStage(value)
  }, [])
  const showSubtitle = options.connected && stage === 'speaking' && options.conversation !== 'idle'

  useEffect(() => {
    if (!showSubtitle) {
      setSubtitle('')
      return
    }
    const updateSubtitle = () => {
      const timeMs = latest.current.getAudioTime() * 1000
      const cues = subtitleCues.current
      const cue = cues.find(({ endMs }) => timeMs < endMs) ?? cues.at(-1)
      setSubtitle(cue?.text ?? '')
    }
    updateSubtitle()
    const timer = setInterval(updateSubtitle, 50)
    return () => clearInterval(timer)
  }, [showSubtitle])

  const cancel = useCallback(() => {
    generation.current++
    request.current?.abort()
    pendingQuestion.current = null
    recognition.current?.pause()
    clearTimeout(playbackTimer.current)
    setListening(false)
    setInterim('')
    changeStage('idle')
  }, [changeStage])

  const releaseMicrophone = useCallback(() => {
    microphoneVersion.current++
    recognition.current?.dispose()
    recognition.current = null
    pendingQuestion.current = null
    setAutomatic(false)
    setMicrophoneReady(false)
    setListening(false)
    setFinalizing(false)
    setInterim('')
    setMicrophoneNotice(null)
  }, [])

  useEffect(() => {
    if (!options.connected) {
      if (task.current && stageRef.current !== 'idle') setError('会话已断开，重新连接后可重试本轮。')
      cancel()
      if (previousConnected.current) releaseMicrophone()
    }
    previousConnected.current = options.connected
  }, [options.connected, cancel, releaseMicrophone])
  useEffect(() => () => {
    generation.current++
    request.current?.abort()
    microphoneVersion.current++
    recognition.current?.dispose()
    clearTimeout(playbackTimer.current)
  }, [])

  useEffect(() => {
    const leave = () => { cancel(); releaseMicrophone() }
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [cancel, releaseMicrophone])

  useEffect(() => {
    if (!task.current || !['waiting-audio', 'speaking'].includes(stageRef.current)) return
    if (options.conversation === 'playing') {
      if (stageRef.current === 'waiting-audio') setLatency(Math.round(performance.now() - task.current.startedAt))
      changeStage('speaking')
    } else if (options.conversation === 'idle' && stageRef.current === 'speaking' && sentLastAudio.current) {
      clearTimeout(playbackTimer.current)
      task.current = null
      changeStage('idle')
    }
  }, [options.conversation, changeStage])

  const run = useCallback(async (current: Task) => {
    if (!latest.current.connected || stageRef.current !== 'idle') return
    if (!current.acknowledgement) {
      recognition.current?.pause()
      setListening(false)
      setInterim('')
    }
    setError(null)
    setMicrophoneNotice(null)
    setLatency(null)
    task.current = current
    const version = ++generation.current
    const abort = new AbortController()
    request.current = abort
    sentLastAudio.current = false
    const active = () => generation.current === version && latest.current.connected && !abort.signal.aborted
    let playbackStarted = false
    let sentAudioMs = 0
    const play = (text: string, audio: SpeechAudio, end: boolean) => {
      if (!active()) return
      sentLastAudio.current = end
      latest.current.playAudio(audio.pcm, end)
      const sentences = text.replace(/\s+/g, ' ').split(/。+/)
        .map((sentence) => sentence.trim().replace(/[！？!?]+$/, '').trimEnd())
        .filter(Boolean)
        .map((sentence) => {
          const line = `${sentence}。`
          return { line, length: Array.from(subtitleSegmenter.segment(line)).length }
        })
      // TTS returns PCM without character timestamps, so weight each subtitle by its length.
      const totalLength = sentences.reduce((total, sentence) => total + sentence.length, 0)
      let elapsedLength = 0
      for (const { line, length } of sentences) {
        elapsedLength += length
        subtitleCues.current.push({
          text: line,
          endMs: sentAudioMs + audio.durationMs * elapsedLength / totalLength,
        })
      }
      sentAudioMs += audio.durationMs
      if (!playbackStarted) changeStage('waiting-audio')
      playbackStarted = true
      clearTimeout(playbackTimer.current)
      playbackTimer.current = setTimeout(() => {
        if (!active()) return
        abort.abort()
        latest.current.interrupt()
        setError('数字人播放未正常结束，可重试播放本轮回复。')
        changeStage('idle')
      }, end ? Math.max(20_000, audio.durationMs + 15_000) : 75_000)
    }
    try {
      let openingText = ''
      let openingAudio: Promise<SpeechAudio | null> | undefined
      if (!current.reply) {
        changeStage('thinking')
        const result = await chat(sessionId.current, current.requestId, current.text, abort.signal, (text) => {
          if (openingAudio || !active()) return
          openingText = text
          changeStage('synthesizing')
          openingAudio = synthesize(text, abort.signal).then((audio) => {
            play(text, audio, false)
            return audio
          }).catch(() => null)
        })
        if (!active()) return
        current.reply = result.reply
        setTimings({ llmMs: result.llmMs })
      } else changeStage('synthesizing')
      if (!current.added) {
        current.added = true
        setMessages((items) => [...items, { id: `${current.requestId}-reply`, role: 'assistant', text: current.reply!, test: current.test }])
      }
      const opening = await openingAudio
      if (!active()) return
      if (!playbackStarted) changeStage('synthesizing')
      if (opening) {
        const rest = current.reply.startsWith(openingText) ? current.reply.slice(openingText.length).trim() : ''
        if (!rest) throw new Error('模型回复前后不一致，请重试播放本轮回复。')
        const tail = await synthesize(rest, abort.signal)
        if (!active()) return
        setTimings((previous) => ({ ...previous, ttsMs: opening.ttsMs + tail.ttsMs, convertMs: opening.convertMs + tail.convertMs }))
        play(rest, tail, true)
      } else {
        current.audio ??= await synthesize(current.reply, abort.signal)
        if (!active()) return
        setTimings((previous) => ({ ...previous, ttsMs: current.audio!.ttsMs, convertMs: current.audio!.convertMs }))
        play(current.reply, current.audio, true)
      }
    } catch (failure) {
      if (!active()) return
      abort.abort()
      clearTimeout(playbackTimer.current)
      if (playbackStarted) latest.current.interrupt()
      setError(failure instanceof Error ? failure.message : '本轮暂时未能完成，请重试。')
      changeStage('idle')
    }
  }, [changeStage])

  const submit = useCallback((text: string, startedAt = performance.now()) => {
    const clean = text.trim()
    if (!clean || clean.length > 2000 || !latest.current.connected || stageRef.current !== 'idle') return false
    const current: Task = { requestId: crypto.randomUUID(), text: clean, startedAt }
    setMessages((items) => [...items, { id: current.requestId, role: 'user', text: clean }])
    void run(current)
    return true
  }, [run])

  const submitSpeech = useCallback((text: string, endedAt: number) => {
    if (submit(text, endedAt)) return
    setMicrophoneNotice('这句话太长了，请分成几次提问。')
    recognition.current?.resume()
  }, [submit])

  useEffect(() => {
    if (!options.connected || !automatic || !microphoneReady || microphoneError) {
      recognition.current?.pause()
      return
    }
    if (stage === 'idle' && pendingQuestion.current) {
      const { text, endedAt } = pendingQuestion.current
      pendingQuestion.current = null
      submitSpeech(text, endedAt)
    } else if (stage === 'idle' || stage === 'speaking' || task.current?.acknowledgement) {
      if (!pendingQuestion.current) recognition.current?.resume()
    } else recognition.current?.pause()
  }, [options.connected, automatic, microphoneReady, stage, error, microphoneError, submitSpeech])

  const interruptForSpeech = useCallback((text: string) => {
    if (!latest.current.connected || latest.current.conversation !== 'playing' ||
      stageRef.current !== 'speaking' || task.current?.acknowledgement) return
    // Count recognized letters and digits, excluding punctuation and whitespace.
    if ((text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < INTERRUPTION_MIN_CHARACTERS) return
    request.current?.abort()
    clearTimeout(playbackTimer.current)
    changeStage('idle')
    setSubtitle('')
    latest.current.interrupt()
    void run({ requestId: crypto.randomUUID(), text: '', startedAt: performance.now(), reply: ACKNOWLEDGEMENT, acknowledgement: true })
  }, [changeStage, run])

  const enableAutomatic = useCallback(() => {
    if (recognition.current) {
      setAutomatic(true)
      setMicrophoneError(null)
      return
    }
    const version = ++microphoneVersion.current
    setAutomatic(true)
    setMicrophoneError(null)
    setInterim('')
    const failMicrophone = (message: string) => {
      if (version !== microphoneVersion.current) return
      releaseMicrophone()
      setMicrophoneError(message)
    }
    const input = new AutomaticSpeechInput({
      onInterim: (text) => {
        if (version !== microphoneVersion.current) return
        setMicrophoneNotice(null)
        setInterim(text)
        interruptForSpeech(text)
      },
      onFinal: (text, endedAt) => {
        if (version !== microphoneVersion.current || !latest.current.connected) return
        // A browser may return its first usable transcript only after a pause.
        interruptForSpeech(text)
        setInterim('')
        if (stageRef.current === 'idle') submitSpeech(text, endedAt)
        else if (task.current?.acknowledgement) pendingQuestion.current = { text, endedAt }
        else if (stageRef.current === 'speaking') recognition.current?.resume()
      },
      onListening: setListening,
      onFinalizing: setFinalizing,
      onNoTranscript: () => {
        if (stageRef.current === 'idle') setMicrophoneNotice('没听清刚才的问题，请再说一次。')
      },
      onError: failMicrophone,
    })
    recognition.current = input
    // prepare() creates/resumes its AudioContext and requests microphone access
    // synchronously within the same start click as AvatarKit's audio setup.
    void input.prepare().then(() => {
      if (version === microphoneVersion.current) setMicrophoneReady(true)
    }).catch((failure) => {
      const name = failure && typeof failure === 'object' && 'name' in failure ? failure.name : ''
      failMicrophone(name === 'NotAllowedError' ? '请在浏览器中允许麦克风后重新开始后采。' : failure instanceof Error ? failure.message : '麦克风暂时无法启动，请重新开始后采。')
    })
  }, [interruptForSpeech, submitSpeech, releaseMicrophone])

  const pauseAutomatic = useCallback(() => {
    setAutomatic(false)
    pendingQuestion.current = null
    recognition.current?.pause()
    setInterim('')
  }, [])

  const retry = useCallback(() => {
    if (task.current) { task.current.startedAt = performance.now(); void run(task.current) }
  }, [run])
  const testVoice = useCallback(() => {
    if (!latest.current.connected || stageRef.current !== 'idle') return
    setTimings({})
    void run({ requestId: crypto.randomUUID(), text: '', test: true, startedAt: performance.now(), reply: '以前那些好的时候，我都记得。' })
  }, [run])
  const stop = useCallback(() => {
    cancel()
    latest.current.interrupt()
    task.current = null
    setError(null)
  }, [cancel])
  const end = useCallback(() => { stop(); releaseMicrophone(); setMicrophoneError(null) }, [stop, releaseMicrophone])
  const reset = useCallback(() => {
    end()
    sessionId.current = crypto.randomUUID()
    setMessages([])
    setLatency(null)
    setTimings({})
  }, [end])

  return {
    messages, stage, subtitle: showSubtitle ? subtitle : '', listening, interim, error, latency, timings,
    automatic, microphoneReady, microphoneError, microphoneNotice, finalizing,
    speechAvailable: speechSupported(), canRetry: Boolean(error && task.current),
    busy: stage !== 'idle', submit, enableAutomatic, pauseAutomatic,
    retry, testVoice, stop, end, reset,
  }
}
