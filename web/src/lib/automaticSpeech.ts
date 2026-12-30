import { BrowserSpeechInput, speechSupported } from './speechRecognition'

export const SILENCE_MS = 650
const INTERIM_WAIT_MS = 320
const EMPTY_WAIT_MS = 1200

// Microphone samples, not ASR result timing, determine the end of a turn.
export class SilenceDetector {
  private noiseFloor = 0.003
  private voiceSince: number | null = null
  private lastVoice: number | null = null
  private lastLoudVoice: number | null = null
  private hasSpeech = false
  private finished = false

  noteTranscript(now: number) {
    // Recognized quiet speech may fall below the amplitude threshold.
    this.hasSpeech = true
    if (this.lastLoudVoice === null || now - this.lastLoudVoice >= SILENCE_MS) this.lastVoice = now
  }

  sample(rms: number, now: number): number | null {
    if (this.finished) return null
    const threshold = Math.max(0.012, this.noiseFloor * 3)
    if (rms >= threshold) {
      this.voiceSince ??= now
      this.lastVoice = now
      this.lastLoudVoice = now
      if (now - this.voiceSince >= 100) this.hasSpeech = true
    } else {
      this.voiceSince = null
      if (!this.hasSpeech) this.noiseFloor = this.noiseFloor * 0.98 + Math.min(rms, 0.012) * 0.02
    }
    if (this.hasSpeech && this.lastVoice !== null && now - this.lastVoice >= SILENCE_MS) {
      this.finished = true
      return this.lastVoice
    }
    return null
  }
}

export interface ActivityMonitor {
  readonly audioTrack?: MediaStreamTrack
  prepare(): Promise<void>
  start(onSample: (rms: number, now: number) => void): void
  pause(): void
  dispose(): void
}

export class MicrophoneMonitor implements ActivityMonitor {
  private context: AudioContext | null = null
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private analyser: AnalyserNode | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  get audioTrack() { return this.stream?.getAudioTracks()[0] }

  async prepare() {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
      throw new Error('当前浏览器无法开启麦克风，请用 Chrome 或 Edge，或直接用文字提问。')
    }
    // Invoked directly from the start click, before permission awaits.
    const context = new AudioContext()
    this.context = context
    const resuming = context.resume().catch(() => {})
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    } })
    if (this.disposed) { stream.getTracks().forEach((track) => track.stop()); return }
    this.stream = stream
    await resuming
    if (this.disposed) return
    this.source = context.createMediaStreamSource(stream)
    this.analyser = context.createAnalyser()
    this.analyser.fftSize = 2048
    this.source.connect(this.analyser)
    // Never connect microphone samples to the speakers.
    this.pause()
  }

  start(onSample: (rms: number, now: number) => void) {
    if (this.disposed || !this.analyser || !this.stream) return
    clearInterval(this.timer)
    this.stream.getAudioTracks().forEach((track) => { track.enabled = true })
    const analyser = this.analyser
    const samples = new Float32Array(analyser.fftSize)
    this.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      onSample(Math.sqrt(sum / samples.length), performance.now())
    }, 40)
  }

  pause() {
    clearInterval(this.timer)
    this.stream?.getAudioTracks().forEach((track) => { track.enabled = false })
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.pause()
    this.source?.disconnect()
    this.stream?.getTracks().forEach((track) => track.stop())
    this.stream = null
    if (this.context && this.context.state !== 'closed') void this.context.close().catch(() => {})
    this.context = null
  }
}

interface Callbacks {
  onInterim(text: string): void
  onFinal(text: string, speechEndedAt: number): void
  onListening(listening: boolean): void
  onFinalizing(finalizing: boolean): void
  onNoTranscript(): void
  onError(message: string): void
}

// One microphone stream spans the interview. Native ASR restarts preserve the current question.
export class AutomaticSpeechInput {
  private input: BrowserSpeechInput | null = null
  private active = false
  private disposed = false
  private prepared = false
  private version = 0
  private prefix = ''
  private transcript = ''
  private networkFailures = 0
  private finalizing = false
  private speechEndedAt = 0
  private detector = new SilenceDetector()
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private finalizeTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private callbacks: Callbacks, private monitor: ActivityMonitor = new MicrophoneMonitor()) {}

  async prepare() {
    if (!speechSupported()) throw new Error('当前浏览器不支持语音识别，请用 Chrome 或 Edge，或直接用文字提问。')
    await this.monitor.prepare()
    if (!this.disposed) this.prepared = true
  }

  resume() {
    if (this.active || this.disposed || !this.prepared) return
    this.active = true
    const version = ++this.version
    this.prefix = ''
    this.transcript = ''
    this.networkFailures = 0
    this.finalizing = false
    this.detector = new SilenceDetector()
    this.callbacks.onFinalizing(false)
    this.callbacks.onListening(true)
    this.monitor.start((rms, now) => {
      if (!this.active || version !== this.version || this.finalizing) return
      const endedAt = this.detector.sample(rms, now)
      if (endedAt !== null) this.finalize(endedAt)
    })
    this.startRecognition(version)
  }

  private startRecognition(version: number) {
    if (!this.active || this.disposed || this.finalizing || version !== this.version) return
    const current = () => this.active && version === this.version
    try {
      let restartDelay = 60
      const input = new BrowserSpeechInput({
        onTranscript: (text, isFinal) => {
          if (!current()) return
          const hadTranscript = Boolean(this.transcript)
          if (text !== this.transcript) this.detector.noteTranscript(performance.now())
          this.transcript = text
          this.networkFailures = 0
          this.callbacks.onInterim(this.prefix + text)
          if (!this.finalizing) return
          if (isFinal) this.finish()
          else if (!hadTranscript) this.waitForTranscript(INTERIM_WAIT_MS)
        },
        onEnd: () => {
          if (!current()) return
          this.input = null
          if (this.finalizing) this.finish()
          else {
            this.prefix += this.transcript
            this.transcript = ''
            this.restartTimer = setTimeout(() => this.startRecognition(version), restartDelay)
          }
        },
        onError: (message, code) => {
          if (!current() || code === 'no-speech' || code === 'aborted') return
          if (code === 'network' && this.networkFailures < 2) {
            this.networkFailures++
            restartDelay = 250 * this.networkFailures
            return
          }
          this.pause()
          this.callbacks.onError(message)
        },
      })
      this.input = input
      input.start(this.monitor.audioTrack)
    } catch (error) {
      this.pause()
      this.callbacks.onError(error instanceof Error ? error.message : '语音识别暂时无法启动。')
    }
  }

  private finalize(speechEndedAt: number) {
    if (!this.active || this.finalizing) return
    this.finalizing = true
    this.speechEndedAt = speechEndedAt
    clearTimeout(this.restartTimer)
    this.callbacks.onListening(false)
    this.callbacks.onFinalizing(true)
    if (!this.input) { this.finish(); return }
    // Give the browser a longer window only when it has returned no words yet.
    this.waitForTranscript(this.prefix || this.transcript ? INTERIM_WAIT_MS : EMPTY_WAIT_MS)
    this.input.stop()
  }

  private waitForTranscript(delay: number) {
    clearTimeout(this.finalizeTimer)
    this.finalizeTimer = setTimeout(() => this.finish(), delay)
  }

  private finish() {
    if (!this.active || !this.finalizing) return
    const text = (this.prefix + this.transcript).trim()
    const endedAt = this.speechEndedAt
    this.pause()
    if (text) this.callbacks.onFinal(text, endedAt)
    else {
      this.callbacks.onNoTranscript()
      this.resume()
    }
  }

  pause() {
    this.active = false
    this.version++
    clearTimeout(this.restartTimer)
    clearTimeout(this.finalizeTimer)
    this.monitor.pause()
    this.input?.abort()
    this.input = null
    this.finalizing = false
    this.callbacks.onListening(false)
    this.callbacks.onFinalizing(false)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.pause()
    this.monitor.dispose()
  }
}
