interface RecognitionResult { isFinal: boolean; 0: { transcript: string } }
interface RecognitionEvent { results: ArrayLike<RecognitionResult> }
interface RecognitionInstance {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: RecognitionEvent) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(audioTrack?: MediaStreamTrack): void
  stop(): void
  abort(): void
}
type RecognitionConstructor = new () => RecognitionInstance
type SpeechWindow = Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }

function constructor(): RecognitionConstructor | undefined {
  const browser = window as SpeechWindow
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition
}
export const speechSupported = () => Boolean(constructor())

const messages: Record<string, string> = {
  'not-allowed': '麦克风权限未开启，请在浏览器地址栏允许使用麦克风。',
  'service-not-allowed': '当前浏览器无法使用语音识别服务，可以先用文字提问。',
  'audio-capture': '无法访问麦克风，请检查设备连接和系统权限。',
  network: '语音识别服务连接失败，可以先用文字提问。',
  'no-speech': '没有听到清楚的语音，请再说一次。',
  'language-not-supported': '当前识别服务不支持普通话，可以先用文字提问。',
}

export class BrowserSpeechInput {
  private recognition: RecognitionInstance
  private active = false

  constructor(callbacks: {
    onTranscript(text: string, isFinal: boolean): void
    onEnd(): void
    onError(message: string, code?: string): void
  }) {
    const Recognition = constructor()
    if (!Recognition) throw new Error('当前浏览器不支持语音识别，可以先用文字提问。')
    this.recognition = new Recognition()
    this.recognition.lang = 'zh-CN'
    this.recognition.continuous = true
    this.recognition.interimResults = true
    this.recognition.onresult = (event) => {
      if (!this.active) return
      let text = ''
      let isFinal = true
      for (let index = 0; index < event.results.length; index++) {
        const result = event.results[index]
        text += result[0].transcript
        isFinal &&= result.isFinal
      }
      if (text.trim()) callbacks.onTranscript(text, isFinal)
    }
    this.recognition.onerror = (event) => {
      if (!this.active || event.error === 'aborted') return
      callbacks.onError(messages[event.error] ?? `语音识别未完成（${event.error}），请重试或用文字提问。`, event.error)
    }
    this.recognition.onend = () => {
      if (!this.active) return
      this.active = false
      callbacks.onEnd()
    }
  }

  start(audioTrack?: MediaStreamTrack) {
    this.active = true
    try { this.recognition.start(audioTrack) } catch (error) { this.active = false; throw error }
  }

  stop() { if (this.active) this.recognition.stop() }
  abort() {
    this.active = false
    this.recognition.onresult = null
    this.recognition.onend = null
    this.recognition.onerror = null
    this.recognition.abort()
  }
}
