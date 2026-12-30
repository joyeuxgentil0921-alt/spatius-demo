import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { SpatiusSession } from '../lib/spatius'
import type { SessionState } from '../lib/spatius'

const sdk = vi.hoisted(() => ({
  initialize: vi.fn(), cleanup: vi.fn(), setToken: vi.fn(), load: vi.fn(), cancelLoad: vi.fn(),
  views: [] as Array<{
    onFirstRendering?: () => void
    dispose: ReturnType<typeof vi.fn>
    controller: {
      initializeAudioContext: ReturnType<typeof vi.fn>
      start: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      send: ReturnType<typeof vi.fn>
      interrupt: ReturnType<typeof vi.fn>
      setVolume: ReturnType<typeof vi.fn>
      onConnectionState?: (state: string) => void
      onConversationState?: (state: string) => void
      onError?: (error: { code: string }) => void
    }
  }>,
}))

vi.mock('@spatius/avatarkit', () => ({
  AvatarSDK: { initialize: sdk.initialize, cleanup: sdk.cleanup, setSessionToken: sdk.setToken },
  AvatarManager: { shared: { load: sdk.load, cancelLoad: sdk.cancelLoad } },
  DrivingServiceMode: { direct: 'direct' }, LogLevel: { warning: 'warning' },
  AvatarView: class {
    onFirstRendering?: () => void
    dispose = vi.fn()
    controller = {
      initializeAudioContext: vi.fn(async () => {}),
      start: vi.fn(async () => { this.controller.onConnectionState?.('connected') }),
      close: vi.fn(() => { this.controller.onConnectionState?.('disconnected') }),
      send: vi.fn(() => 'conversation-test'),
      interrupt: vi.fn(),
      setVolume: vi.fn(),
      onConnectionState: undefined as ((state: string) => void) | undefined,
      onConversationState: undefined as ((state: string) => void) | undefined,
      onError: undefined as ((error: { code: string }) => void) | undefined,
    }
    constructor() { sdk.views.push(this) }
  },
}))

vi.mock('../lib/automaticSpeech', () => ({ AutomaticSpeechInput: class {
  constructor(private callbacks: { onListening(value: boolean): void; onFinalizing(value: boolean): void }) {}
  prepare = vi.fn(async () => {})
  resume = vi.fn(() => this.callbacks.onListening(true))
  pause = vi.fn(() => { this.callbacks.onListening(false); this.callbacks.onFinalizing(false) })
  dispose = vi.fn(() => this.pause())
} }))

const sessions: SpatiusSession[] = []
let requests: string[]
beforeEach(() => {
  sdk.views.length = 0
  sdk.initialize.mockResolvedValue(undefined)
  sdk.load.mockResolvedValue({ id: 'avatar' })
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    requests.push(path)
    return new Response(JSON.stringify(path === '/api/config'
      ? { appId: 'app_test', avatarId: 'test-avatar', region: 'cn-beijing' }
      : { sessionToken: 'test-token', expiresAt: Math.floor(Date.now() / 1000) + 900 }),
    { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose()
  vi.unstubAllGlobals()
  await Promise.resolve()
})

async function loadedSession() {
  const states: SessionState[] = []
  const session = new SpatiusSession((state) => states.push(state))
  sessions.push(session)
  await session.load(document.createElement('div'))
  const view = sdk.views.at(-1)!
  return { session, view, states, state: () => states.at(-1)! }
}

describe('AvatarKit session lifecycle', () => {
  it('keeps the button disabled until the first rendered frame, including StrictMode', async () => {
    const mounted = render(<StrictMode><App /></StrictMode>)
    await waitFor(() => expect(sdk.views).toHaveLength(1))
    expect(screen.getByRole('button', { name: '开始后采' })).toBeDisabled()
    act(() => sdk.views[0].onFirstRendering?.())
    expect(screen.getByRole('button', { name: '开始后采' })).toBeEnabled()
    mounted.unmount()
    expect(sdk.views[0].dispose).toHaveBeenCalledOnce()
  })

  it('initializes audio inside the click before starting, and ignores repeat starts', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    let releaseAudio!: () => void
    view.controller.initializeAudioContext.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseAudio = resolve }))
    const first = session.start()
    expect(view.controller.initializeAudioContext).toHaveBeenCalledOnce()
    expect(view.controller.start).not.toHaveBeenCalled()
    await session.start()
    expect(view.controller.initializeAudioContext).toHaveBeenCalledOnce()
    releaseAudio()
    await first
    expect(view.controller.start).toHaveBeenCalledOnce()
    expect(state().phase).toBe('connected')
  })

  it('waits for a delayed connected event after start resolves', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    view.controller.start.mockResolvedValueOnce(undefined)
    await session.start()
    expect(state().phase).toBe('starting')
    expect(view.controller.close).not.toHaveBeenCalled()
    view.controller.onConnectionState?.('connected')
    expect(state().phase).toBe('connected')
  })

  it('allows retry after audio is blocked and refreshes the token', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    view.controller.initializeAudioContext.mockRejectedValueOnce(new Error('Audio blocked'))
    await session.start()
    expect(state().phase).toBe('error')
    expect(view.controller.start).not.toHaveBeenCalled()
    await session.start()
    expect(state().phase).toBe('connected')
    expect(requests.filter((path) => path === '/api/session-token')).toHaveLength(2)
  })

  it('closes a pending connection after the deadline and permits retry', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    vi.useFakeTimers()
    try {
      view.controller.start.mockResolvedValueOnce(undefined)
      await session.start()
      expect(state().phase).toBe('starting')
      await vi.advanceTimersByTimeAsync(25_000)
      expect(state().phase).toBe('error')
      expect(state().canRetryStart).toBe(true)
      expect(view.controller.close).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes a token when the ready page has been open too long', async () => {
    const { session, view } = await loadedSession()
    view.onFirstRendering?.()
    const realNow = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 901_000)
    await session.start()
    clock.mockRestore()
    expect(requests.filter((path) => path === '/api/session-token')).toHaveLength(2)
  })

  it('stops an in-flight start when the user ends the session', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    let releaseAudio!: () => void
    view.controller.initializeAudioContext.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseAudio = resolve }))
    const starting = session.start()
    session.end()
    releaseAudio()
    await starting
    expect(view.controller.start).not.toHaveBeenCalled()
    expect(view.dispose).toHaveBeenCalledOnce()
    expect(state().phase).toBe('ended')
  })

  it('exposes a recoverable error on unexpected disconnection', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    await session.start()
    view.controller.onConnectionState?.('disconnected')
    expect(state().phase).toBe('error')
    expect(state().canRetryStart).toBe(true)
  })

  it('shows a config error without initializing the SDK', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ detail: '请填写配置。' }), { status: 503 }))
    const { state } = await loadedSession()
    expect(state().phase).toBe('error')
    expect(state().error).toBe('请填写配置。')
    expect(sdk.initialize).not.toHaveBeenCalled()
  })

  it('starts and stops through the same button while preserving the avatar preview', async () => {
    const mounted = render(<App />)
    await waitFor(() => expect(sdk.views).toHaveLength(1))
    act(() => sdk.views[0].onFirstRendering?.())
    fireEvent.click(screen.getByRole('button', { name: '开始后采' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '结束后采' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '结束后采' }))
    expect(screen.getByRole('button', { name: '开始后采' })).toBeEnabled()
    expect(sdk.views[0].controller.close).toHaveBeenCalled()
    expect(sdk.views[0].dispose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '开始后采' }))
    await waitFor(() => expect(sdk.views[0].controller.start).toHaveBeenCalledTimes(2))
    mounted.unmount()
    expect(sdk.views[0].dispose).toHaveBeenCalledOnce()
  })

  it('only shows the heading and two controls and applies mute before and during the session', async () => {
    const mounted = render(<App />)
    await waitFor(() => expect(sdk.views).toHaveLength(1))
    act(() => sdk.views[0].onFirstRendering?.())
    expect(screen.getAllByRole('button')).toHaveLength(2)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('成为许飞的临时PD。')
    fireEvent.click(screen.getByRole('button', { name: '关闭许飞声音' }))
    expect(screen.getByRole('button', { name: '开启许飞声音' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '开始后采' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '结束后采' })).toBeEnabled())
    expect(sdk.views[0].controller.setVolume).toHaveBeenLastCalledWith(0)
    fireEvent.click(screen.getByRole('button', { name: '开启许飞声音' }))
    expect(sdk.views[0].controller.setVolume).toHaveBeenLastCalledWith(1)
    expect(sdk.views[0].controller.start).toHaveBeenCalledOnce()
    mounted.unmount()
  })

  it('cancels an old start without disrupting a newer start', async () => {
    const { session, view, state } = await loadedSession()
    view.onFirstRendering?.()
    let release!: () => void
    view.controller.initializeAudioContext.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    const oldStart = session.start()
    session.stop()
    expect(state().phase).toBe('ready')
    await session.start()
    release()
    await oldStart
    expect(state().phase).toBe('connected')
    expect(view.controller.start).toHaveBeenCalledOnce()
  })
})
