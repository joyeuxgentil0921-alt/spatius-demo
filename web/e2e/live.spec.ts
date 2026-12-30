import { expect, test } from '@playwright/test'
import { endCall, installAudioProbe, installVoiceInput, openAndStart, speak, waitForSpeaking } from './support'

test('real avatar first frame, audio initialization, connection, and cleanup', async ({ page, context }) => {
  await installVoiceInput(page, context)
  const wasm: Array<{ status: number; mime: string }> = []
  page.on('response', (response) => {
    if (new URL(response.url()).pathname.endsWith('.wasm')) wasm.push({ status: response.status(), mime: response.headers()['content-type'] ?? '' })
  })
  await openAndStart(page)
  try {
    expect(wasm.length).toBeGreaterThan(0)
    for (const response of wasm) { expect(response.status).toBe(200); expect(response.mime).toContain('application/wasm') }
    await expect(page.getByRole('button', { name: '结束后采', exact: true })).toBeEnabled()
    await expect(page.getByRole('button')).toHaveCount(2)
  } finally { await endCall(page) }
  await expect(page.locator('.avatar-card')).toHaveAttribute('data-connection-state', 'disconnected')
  await expect(page.getByRole('button', { name: '开始后采', exact: true })).toBeEnabled()
})

test('four contextual questions produce real avatar speech', async ({ page, context }) => {
  test.setTimeout(300_000)
  await installVoiceInput(page, context)
  await installAudioProbe(page)
  let motionPackets = 0
  page.on('websocket', (socket) => socket.on('framereceived', (frame) => { if (typeof frame.payload !== 'string') motionPackets++ }))
  await openAndStart(page)
  try {
    for (const [index, question] of ['你怎么理解喜欢一个人，却不想回到原来的关系里？', '那你刚才说的这些，会不会把过去那些好的日子也否定掉？', '你愿意选一个记得的日常小事，说说为什么那些好还算数吗？', '这次告别之后，你最想把力气用在哪里？'].entries()) {
      await speak(page, question)
      await waitForSpeaking(page)
      await expect(page.locator('.avatar-card')).toHaveAttribute('data-busy', 'false', { timeout: 90_000 })
      await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true', { timeout: 90_000 })
      console.log('Completed real spoken interview round:', index + 1)
    }
    expect(motionPackets).toBeGreaterThan(0)
    expect(await page.evaluate(() => (window as unknown as { __speechProbe: { peak: number } }).__speechProbe.peak)).toBeGreaterThan(0.01)
    await page.screenshot({ path: 'test-results/live-interview-desktop.png', fullPage: true })
  } finally { await endCall(page) }
})
