import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { useInterview } from '../hooks/useInterview'
import { SILENCE_MS } from '../lib/automaticSpeech'

type Interview = ReturnType<typeof useInterview>
const stages = {
  idle: '等待你的问题', thinking: '正在组织回答…', synthesizing: '正在准备语音…',
  'waiting-audio': '准备播放回答…', speaking: '数字人正在回答',
}
const silenceSeconds = SILENCE_MS / 1000

export default function InterviewPanel({ interview, connected }: { interview: Interview; connected: boolean }) {
  const [draft, setDraft] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const rounds = interview.messages.filter((item) => item.role === 'user').length
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [interview.messages])

  const send = (event?: FormEvent) => {
    event?.preventDefault()
    if (interview.submit(draft)) setDraft('')
  }
  return (
    <section className="interview-panel" aria-labelledby="interview-title">
      <div className="interview-header">
        <div><p className="eyebrow">THE CONVERSATION</p><h2 id="interview-title">你来问，慢慢聊。</h2></div>
        <div className="interview-tools"><span>{rounds ? `${rounds} 轮提问` : '临时 PD 席位'}</span><button type="button" onClick={interview.testVoice} disabled={!connected || interview.busy || interview.finalizing}>语音试音</button></div>
      </div>
      <div className="conversation-list" ref={listRef} role="log" aria-label="后采对话记录" aria-live="polite">
        {!interview.messages.length && <div className="conversation-empty"><span aria-hidden="true">“</span><p>你是临时 PD，可以直接提问。</p><small>从你最想了解的那件事开始，也可以接着上一轮追问。</small></div>}
        {interview.messages.map((message) => <article key={message.id} className={`message message-${message.role}`}><span className="message-label">{message.test ? '语音试音' : message.role === 'user' ? '临时 PD' : '许飞数字人'}</span><p>{message.text}</p></article>)}
      </div>
      {interview.error && <div className="interview-error" role="alert"><p>{interview.error}</p>{interview.canRetry && <button onClick={interview.retry} disabled={!connected || interview.busy}>重试本轮</button>}</div>}
      {interview.microphoneError && <div className="microphone-error" role="alert">{interview.microphoneError}</div>}
      <div className="interview-state" role="status"><span className={interview.busy || interview.listening ? 'active' : ''}><i />{!connected ? '开始后采后自动聆听' : interview.busy ? stages[interview.stage] : interview.finalizing ? '正在确认识别结果…' : interview.listening ? `正在听，停顿约 ${silenceSeconds} 秒后自动提交…` : interview.automatic && !interview.microphoneReady ? '正在开启麦克风…' : '聆听已暂停，也可以用文字提问'}</span>{interview.latency !== null && <small>响应约 {(interview.latency / 1000).toFixed(1)} 秒</small>}{['speaking', 'waiting-audio'].includes(interview.stage) && <button onClick={interview.stop}>停止播放</button>}</div>
      {(interview.listening || interview.finalizing) && <p className="interim-text" aria-live="polite">{interview.interim || '直接说出问题，说完稍作停顿即可发送。'}</p>}
      <form onSubmit={send} className="question-form">
        <label className="sr-only" htmlFor="interview-question">输入后采问题</label>
        <textarea id="interview-question" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={2000} rows={2} placeholder="也可以直接输入问题…" disabled={!connected || interview.busy || interview.finalizing} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() } }} />
        <div className="question-actions"><button type="button" className={`button-microphone ${interview.automatic ? 'is-listening' : ''}`} onClick={interview.automatic ? interview.pauseAutomatic : interview.enableAutomatic} disabled={!connected || !interview.speechAvailable}><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3" stroke="currentColor" strokeWidth="1.5" /><path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3m-3 0h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>{interview.automatic ? '暂停聆听' : '恢复聆听'}</button><span className="input-hint">{interview.speechAvailable ? `无人声约 ${silenceSeconds} 秒后自动提交` : '当前浏览器未提供语音识别，可用文字提问'}</span><button type="submit" className="button-send" disabled={!connected || interview.busy || interview.finalizing || !draft.trim()}>发送问题 <span aria-hidden="true">↗</span></button></div>
      </form>
    </section>
  )
}
