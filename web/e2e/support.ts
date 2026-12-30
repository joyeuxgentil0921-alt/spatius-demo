import { expect } from '@playwright/test'
import type { BrowserContext, Page } from '@playwright/test'

export async function installVoiceInput(page: Page, context: BrowserContext) {
  await context.grantPermissions(['microphone'], { origin: 'http://127.0.0.1:5173' })
  await page.addInitScript(() => {
    interface Recognition { onresult?: (event: unknown) => void; onend?: () => void }
    const state = { rms: 0, text: '', starts: 0, aborts: 0, trackStops: 0, current: null as Recognition | null }
    ;(window as unknown as { __automaticTest: typeof state }).__automaticTest = state
    class Recognition {
      lang = ''
      continuous = false
      interimResults = false
      start() { state.current = this; state.starts++ }
      stop() { this.onresult?.({ results: [{ isFinal: true, 0: { transcript: state.text } }] }); this.onend?.() }
      abort() { state.aborts++ }
    }
    Object.defineProperty(window, 'SpeechRecognition', { value: Recognition, configurable: true })
    AnalyserNode.prototype.getFloatTimeDomainData = function (samples: Float32Array) { samples.fill(state.rms) }
    const stop = MediaStreamTrack.prototype.stop
    MediaStreamTrack.prototype.stop = function () { state.trackStops++; return stop.call(this) }
  })
}

export async function installAudioProbe(page: Page) {
  await page.addInitScript(() => {
    const state = { count: 0, peak: 0, gain: null as GainNode | null }
    ;(window as unknown as { __speechProbe: typeof state }).__speechProbe = state
    const connect = AudioNode.prototype.connect
    AudioNode.prototype.connect = function (destination: AudioNode | AudioParam, ...args: number[]) {
      if (this instanceof AudioBufferSourceNode && destination instanceof GainNode) state.gain = destination
      return Reflect.apply(connect, this, [destination, ...args])
    } as typeof connect
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>) {
      if (this.buffer) {
        state.count++
        const samples = this.buffer.getChannelData(0)
        for (let index = 0; index < samples.length; index += 23) state.peak = Math.max(state.peak, Math.abs(samples[index]))
      }
      return start.apply(this, args)
    }
  })
}

export async function openAndStart(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('button', { name: '开始后采', exact: true })).toBeEnabled({ timeout: 120_000 })
  await page.getByRole('button', { name: '开始后采', exact: true }).click()
  await expect(page.locator('.avatar-card')).toHaveAttribute('data-connection-state', 'connected', { timeout: 30_000 })
  await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true', { timeout: 10_000 })
}

export async function speak(page: Page, text: string) {
  await page.evaluate((text) => {
    const state = (window as unknown as { __automaticTest: { rms: number; text: string; current: { onresult?: (event: unknown) => void } } }).__automaticTest
    state.rms = 0.08
    state.text = text
    state.current.onresult?.({ results: [{ isFinal: false, 0: { transcript: text } }] })
  }, text)
  await page.waitForTimeout(240)
  await page.evaluate(() => { (window as unknown as { __automaticTest: { rms: number } }).__automaticTest.rms = 0 })
}

export async function waitForSpeaking(page: Page) {
  await page.waitForFunction(() => {
    const card = document.querySelector<HTMLElement>('.avatar-card')
    return card?.dataset.error || card?.dataset.conversationState === 'playing'
  }, undefined, { timeout: 90_000 })
  const error = await page.locator('.avatar-card').getAttribute('data-error')
  if (error) throw new Error(error)
}

export async function endCall(page: Page) {
  if (page.isClosed()) return
  const end = page.getByRole('button', { name: '结束后采', exact: true })
  if (await end.isVisible()) await end.click()
}
