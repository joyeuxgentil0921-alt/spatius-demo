import { useCallback, useEffect, useRef, useState } from 'react'
import { initialState, SpatiusSession } from '../lib/spatius'

export function useSpatius() {
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionRef = useRef<SpatiusSession | null>(null)
  const [state, setState] = useState(initialState)
  const [revision, setRevision] = useState(0)
  const [muted, setMuted] = useState(false)
  const mutedRef = useRef(false)

  useEffect(() => {
    if (!containerRef.current) return
    setState({ ...initialState })
    const session = new SpatiusSession(setState)
    session.setMuted(mutedRef.current)
    sessionRef.current = session
    void session.load(containerRef.current)
    const onPageHide = () => session.end()
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRevision((value) => value + 1)
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      session.dispose()
      sessionRef.current = null
    }
  }, [revision])

  const start = useCallback(() => { void sessionRef.current?.start() }, [])
  const end = useCallback(() => sessionRef.current?.end(), [])
  const stopSession = useCallback(() => sessionRef.current?.stop(), [])
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  const playAudio = useCallback((pcm: ArrayBuffer, end?: boolean) => {
    if (!sessionRef.current) throw new Error('请先开始后采。')
    sessionRef.current.sendAudio(pcm, end)
  }, [])
  const getAudioTime = useCallback(() => sessionRef.current?.getAudioTime() ?? 0, [])
  const interrupt = useCallback(() => sessionRef.current?.interrupt(), [])
  const toggleMute = useCallback(() => {
    mutedRef.current = !mutedRef.current
    setMuted(mutedRef.current)
    sessionRef.current?.setMuted(mutedRef.current)
  }, [])

  return { containerRef, state, start, end, stopSession, reload, playAudio, getAudioTime, interrupt, muted, toggleMute }
}
