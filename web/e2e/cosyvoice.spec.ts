import { expect, test } from '@playwright/test'
import { endCall, installAudioProbe, installVoiceInput, speak, waitForSpeaking } from './support'

test('CosyVoice custom speech plays with working mute and unmute controls', async ({ page, context }) => {
  await installVoiceInput(page, context)
  await installAudioProbe(page)
  // Isolate the layout/audio controls from the external LLM and persona sources.
  // TTS, AvatarKit playback and the measured audio gain remain real.
  await page.route('**/api/chat', async (route) => {
    const { requestId } = route.request().postDataJSON()
    await route.fulfill({ json: { requestId, reply: '嗯，我在。你想先聊什么？我们可以慢慢说。', llmMs: 0 } })
  })
  await page.goto('/')
  await expect(page.getByRole('button', { name: '开始后采', exact: true })).toBeEnabled({ timeout: 120_000 })
  await expect(page.getByRole('button')).toHaveCount(2)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('成为许飞的临时PD。')
  for (const [name, viewport] of [['desktop', { width: 1440, height: 1050 }], ['mobile', { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(viewport)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', viewport.width)
    await page.screenshot({ path: 'test-results/minimal-' + name + '.png', fullPage: true })
  }
  await page.setViewportSize({ width: 1440, height: 1050 })
  await page.getByRole('button', { name: '关闭许飞声音' }).click()
  await expect(page.getByRole('button', { name: '开启许飞声音' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '开始后采', exact: true }).click()
  try {
    await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true', { timeout: 30_000 })
    const responsePromise = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/tts', { timeout: 90_000 })
    await speak(page, '你怎么理解这次告别？')
    const response = await responsePromise
    expect(response.status()).toBe(200)
    expect(response.headers()['x-tts-provider']).toBe('cosyvoice')
    expect(response.headers()['x-tts-model']).toBe('cosyvoice-v3.5-flash')
    await waitForSpeaking(page)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __speechProbe: { peak: number } }).__speechProbe.peak)).toBeGreaterThan(0.01)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __speechProbe: { gain: GainNode | null } }).__speechProbe.gain?.gain.value)).toBe(0)
    await page.getByRole('button', { name: '开启许飞声音' }).click()
    await expect.poll(() => page.evaluate(() => (window as unknown as { __speechProbe: { gain: GainNode | null } }).__speechProbe.gain?.gain.value)).toBe(1)
    await expect(page.getByRole('button')).toHaveCount(2)
    await expect(page.getByRole('button', { name: '关闭许飞声音' })).toHaveText('许飞')
    await expect(page.locator('.avatar-card')).toHaveAttribute('data-connection-state', 'connected')
    await expect(page.locator('.avatar-card')).toHaveAttribute('data-busy', 'false', { timeout: 90_000 })
    await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true', { timeout: 90_000 })
    console.log('CosyVoice speech verified; actual playback gain changed 0 → 1 and listening resumed.')
  } finally { await endCall(page) }
  await expect(page.locator('.avatar-card')).toHaveAttribute('data-connection-state', 'disconnected')
  await expect(page.getByRole('button', { name: '开始后采', exact: true })).toBeEnabled()
})
