import {
  AvatarSDK,
  AvatarManager,
  AvatarView,
  DrivingServiceMode,
  LogLevel,
} from '@spatius/avatarkit'
import { getConfig, getSessionToken } from './api'
import type { SessionToken } from './api'

export type Phase =
  | 'loading-config' | 'initializing' | 'loading-avatar' | 'rendering'
  | 'ready' | 'starting' | 'connected' | 'ended' | 'error'

export interface SessionState {
  phase: Phase
  progress: number | null
  avatarReady: boolean
  audioReady: boolean
  connection: string
  conversation: string
  error: string | null
  canRetryStart: boolean
}

export const initialState: SessionState = {
  phase: 'loading-config',
  progress: null,
  avatarReady: false,
  audioReady: false,
  connection: 'disconnected',
  conversation: 'idle',
  error: null,
  canRetryStart: false,
}

const sdkErrors: Record<string, string> = {
  sessionTokenInvalid: '会话凭证无效，请核对 App ID、API Key 与区域是否一致。',
  sessionTokenExpired: '会话凭证已过期，请重试连接。',
  insufficientBalance: 'Spatius 账户余额不足，请在控制台检查额度。',
  concurrentLimitExceeded: '会话数量已达上限，请先关闭其他数字人页面。',
  avatarIDUnrecognized: '未找到该数字人，请核对 Avatar ID 与所属应用。',
  failedToFetchAvatarMetadata: '无法获取数字人信息，请检查应用、数字人配置与网络。',
  failedToDownloadAvatarAssets: '数字人资源下载失败，请检查网络后重新加载。',
  renderNotSupported: '当前浏览器无法渲染数字人，请使用支持硬件加速的 Chrome 或 Edge。',
  renderInitFailed: '数字人画面初始化失败，请开启浏览器硬件加速后重新加载。',
  renderBlankCanvas: '数字人画面未正常显示，请重新加载。',
  websocketError: '实时连接失败，请检查网络后重试。',
  websocketClosedUnexpected: '实时连接已断开，请重新连接。',
  sessionTimeout: '会话已超时，请重新连接。',
  audioContextNotInitialized: '音频尚未启用，请再次点击“开始后采”。',
  playbackInitFailed: '音频初始化失败，请检查浏览器的音频播放权限。',
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return sdkErrors[String(error.code)] ?? `数字人服务出现异常（${String(error.code)}），请重试。`
  }
  return error instanceof Error ? error.message : '数字人暂时无法连接，请稍后重试。'
}

// AvatarSDK is global. Serialize initialization and cleanup across React StrictMode,
// fast reloads, and user retries so an old cleanup cannot destroy a new view.
let lifecycle: Promise<void> = Promise.resolve()

export class SpatiusSession {
  private state = { ...initialState }
  private readonly abort = new AbortController()
  private view: AvatarView | null = null
  private disposed = false
  private sdkInitialized = false
  private avatarId: string | null = null
  private loadingAvatar = false
  private token: SessionToken | null = null
  private renderTimer: ReturnType<typeof setTimeout> | undefined
  private connectionTimer: ReturnType<typeof setTimeout> | undefined
  private startInFlight = false
  private startVersion = 0
  private volume = 1

  constructor(private readonly onChange: (state: SessionState) => void) {}

  private update(patch: Partial<SessionState>) {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    this.onChange(this.state)
  }

  load(container: HTMLElement): Promise<void> {
    const operation = lifecycle.then(async () => {
      if (this.disposed) return
      try {
        const config = await getConfig(this.abort.signal)
        if (this.disposed) return
        this.avatarId = config.avatarId
        this.update({ phase: 'initializing' })
        this.sdkInitialized = true
        await AvatarSDK.initialize(config.appId, {
          region: config.region,
          drivingServiceMode: DrivingServiceMode.direct,
          logLevel: LogLevel.warning,
        })
        if (this.disposed) return
        this.token = await getSessionToken(this.abort.signal)
        if (this.disposed) return
        AvatarSDK.setSessionToken(this.token.sessionToken)
        this.update({ phase: 'loading-avatar' })
        this.loadingAvatar = true
        const avatar = await AvatarManager.shared.load(config.avatarId, (event) => {
          if (event.type === 'downloading') {
            this.update({ progress: Math.round(Math.max(0, Math.min(1, event.progress ?? 0)) * 100) })
          }
        })
        this.loadingAvatar = false
        if (this.disposed) return
        this.update({ phase: 'rendering', progress: 100 })
        const view = new AvatarView(avatar, container, {
          audioFormat: { sampleRate: 16000, channelCount: 1, inputAudioFormat: 'pcm' },
        })
        this.view = view
        view.controller.setVolume(this.volume)
        this.renderTimer = setTimeout(() => {
          this.fail(new Error('数字人画面加载超时，请检查网络与硬件加速后重新加载。'))
        }, 45_000)
        view.onFirstRendering = () => {
          clearTimeout(this.renderTimer)
          if (this.state.phase !== 'rendering') return
          this.update({ phase: 'ready', avatarReady: true })
        }
        view.controller.onConnectionState = (connection) => {
          if (this.disposed || this.state.phase === 'ended') return
          if (connection === 'connected' && !['starting', 'connected'].includes(this.state.phase)) {
            view.controller.close()
            return
          }
          this.update({ connection })
          if (connection === 'connected') {
            clearTimeout(this.connectionTimer)
            this.update({ phase: 'connected', error: null, canRetryStart: false })
          } else if (connection === 'failed' || (connection === 'disconnected' && this.state.phase === 'connected')) {
            this.fail(new Error('实时连接已断开，请重新连接。'), true)
          }
        }
        view.controller.onConversationState = (conversation) => this.update({ conversation })
        view.controller.onError = (error) => {
          const renderingFailure = ['renderBlankCanvas', 'renderInitFailed', 'renderNotSupported'].includes(error.code)
          this.fail(error, this.state.avatarReady && !renderingFailure)
        }
      } catch (error) {
        if (!this.disposed) this.fail(error)
      }
    })
    lifecycle = operation.catch(() => {})
    return operation
  }

  // Called directly by the button's click handler. No fetch or await precedes
  // initializeAudioContext(), preserving the browser's user activation.
  async start(): Promise<void> {
    if (this.disposed || !this.view || !this.state.avatarReady || this.startInFlight) return
    const phase = this.state.phase
    if (phase !== 'ready' && !(phase === 'error' && this.state.canRetryStart)) return
    this.startInFlight = true
    const version = ++this.startVersion
    this.update({ phase: 'starting', error: null, canRetryStart: false })
    const view = this.view
    try {
      await view.controller.initializeAudioContext()
      if (this.disposed || version !== this.startVersion || this.state.phase !== 'starting') return
      view.controller.setVolume(this.volume)
      this.update({ audioReady: true })
      // An open page may outlive its original 15-minute token.
      if (!this.token || this.token.expiresAt * 1000 < Date.now() + 60_000) {
        this.token = await getSessionToken(this.abort.signal)
        if (this.disposed || version !== this.startVersion || this.state.phase !== 'starting') return
        AvatarSDK.setSessionToken(this.token.sessionToken)
      }
      // start() may resolve when the transport opens, before authentication is
      // confirmed. Keep waiting for onConnectionState instead of closing early.
      this.connectionTimer = setTimeout(() => {
        if (version === this.startVersion && this.state.phase === 'starting') this.fail(new Error('实时连接超时，请检查网络后重试。'), true)
      }, 25_000)
      await view.controller.start()
    } catch (error) {
      if (!this.disposed && version === this.startVersion) this.fail(error, true)
    } finally {
      if (version === this.startVersion) this.startInFlight = false
    }
  }

  private fail(error: unknown, canRetryStart = false) {
    if (this.disposed || this.state.phase === 'ended') return
    clearTimeout(this.renderTimer)
    clearTimeout(this.connectionTimer)
    // Close a failed or partially opened connection to avoid a background session.
    // Mark the error first: close() can synchronously emit disconnected.
    this.token = null
    this.update({ phase: 'error', error: describeError(error), canRetryStart })
    this.view?.controller.close()
  }

  end() {
    if (this.disposed) return
    this.update({ phase: 'ended', connection: 'disconnected', audioReady: false, avatarReady: false, error: null })
    this.dispose()
  }

  stop() {
    if (this.disposed || !this.view || !this.state.avatarReady) return
    this.startVersion++
    this.startInFlight = false
    clearTimeout(this.connectionTimer)
    this.update({ phase: 'ready', connection: 'disconnected', conversation: 'idle', audioReady: false, error: null, canRetryStart: false })
    this.view.controller.close()
  }

  setMuted(muted: boolean) {
    this.volume = muted ? 0 : 1
    if (!this.disposed) this.view?.controller.setVolume(this.volume)
  }

  sendAudio(pcm: ArrayBuffer, end = true): void {
    if (this.disposed || !this.view || this.state.phase !== 'connected') {
      throw new Error('数字人尚未连接，请先开始后采。')
    }
    if (!pcm.byteLength || pcm.byteLength % 2) throw new Error('语音数据格式无效。')
    const conversationId = this.view.controller.send(pcm, end)
    if (!conversationId) throw new Error('数字人未能接收语音，请重新连接后重试。')
  }

  getAudioTime(): number {
    return this.view?.controller.getAudioTime() ?? 0
  }

  interrupt() {
    if (!this.disposed) this.view?.controller.interrupt()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.abort.abort()
    clearTimeout(this.renderTimer)
    clearTimeout(this.connectionTimer)
    if (this.loadingAvatar && this.avatarId) AvatarManager.shared.cancelLoad(this.avatarId)
    this.view?.controller.close()
    this.view?.dispose()
    this.view = null
    lifecycle = lifecycle.then(() => {
      if (this.sdkInitialized) AvatarSDK.cleanup()
    }).catch(() => {})
  }
}
