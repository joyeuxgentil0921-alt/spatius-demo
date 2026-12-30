import { useSpatius } from './hooks/useSpatius'
import { useInterview } from './hooks/useInterview'

function PhoneIcon({ active }: { active: boolean }) {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d={active ? 'M4 15c4.7-4 11.3-4 16 0l-1.5 4-4-1v-3h-5v3l-4 1L4 15Z' : 'M7 3H4.5A1.5 1.5 0 0 0 3 4.6C3.9 13.1 10.9 20.1 19.4 21a1.5 1.5 0 0 0 1.6-1.5V17l-5-2-2 2a15 15 0 0 1-7-7l2-2-2-5Z'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
}

function SoundIcon({ muted }: { muted: boolean }) {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 10v4h4l5 4V6l-5 4H4Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /><path d={muted ? 'm17 9 5 6m0-6-5 6' : 'M17 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
}

export default function App() {
  const { containerRef, state, start, stopSession, reload, playAudio, getAudioTime, interrupt, muted, toggleMute } = useSpatius()
  const connected = state.phase === 'connected'
  const starting = state.phase === 'starting'
  const loading = ['loading-config', 'initializing', 'loading-avatar', 'rendering'].includes(state.phase)
  const interview = useInterview({ connected, conversation: state.conversation, playAudio, getAudioTime, interrupt })
  const needsReload = state.phase === 'ended' || (state.phase === 'error' && !state.canRetryStart)
  const error = state.error || interview.error || interview.microphoneError
  const feedback = error || interview.microphoneNotice || (connected && (
    interview.stage === 'thinking' ? '正在组织回答…' :
    interview.stage === 'synthesizing' || interview.stage === 'waiting-audio' ? '正在准备语音…' :
    interview.stage === 'speaking' ? '数字人正在回答' :
    interview.finalizing ? '正在确认问题…' :
    interview.listening ? '正在聆听，可以直接提问。' : '正在开启麦克风…'
  ))
  const active = connected || starting
  const canUseCall = active || needsReload || state.phase === 'ready' || (state.phase === 'error' && state.canRetryStart)

  const handleCall = () => {
    if (connected || starting) { interview.reset(); stopSession(); return }
    if (needsReload) { interview.reset(); reload(); return }
    start()
    interview.enableAutomatic()
  }

  return (
    <main className="studio-shell">
      <h1>成为许飞的<span>临时PD。</span></h1>
      <section className="avatar-card" aria-label="许飞后采" data-phase={state.phase} data-connection-state={state.connection} data-conversation-state={state.conversation} data-listening={interview.listening} data-busy={interview.busy} data-error={error || undefined}>
        <div className="stage-frame">
          <div className="avatar-stage" ref={containerRef} data-testid="avatar-stage" />
          {loading && <div className="stage-loading" role="progressbar" aria-label="正在加载数字人" aria-valuenow={state.progress ?? undefined}><span /></div>}
          <div className="stage-overlay">
            {interview.subtitle && <p className="stage-subtitle">{interview.subtitle}</p>}
            <div className="stage-controls">
              <button type="button" className="call-button" onClick={handleCall} disabled={!canUseCall} aria-pressed={active} aria-label={active ? '结束后采' : '开始后采'} aria-describedby={error ? 'call-feedback' : undefined}>
                {starting || loading ? <span className="control-spinner" aria-hidden="true" /> : <PhoneIcon active={active} />}
                <span>{active ? '结束后采' : '开始后采'}</span>
                {error && <i className="control-error" aria-hidden="true" />}
              </button>
              <button type="button" className="sound-button" onClick={toggleMute} aria-pressed={muted} aria-label={muted ? '开启许飞声音' : '关闭许飞声音'}>
                <SoundIcon muted={muted} /><span>许飞</span>
              </button>
            </div>
          </div>
        </div>
      </section>
      <div id="call-feedback" className="call-feedback" hidden={!feedback} role={error ? 'alert' : 'status'}>
        {feedback}
        {interview.canRetry && connected && !interview.busy && <button type="button" onClick={interview.retry}>重试本轮</button>}
      </div>
    </main>
  )
}
