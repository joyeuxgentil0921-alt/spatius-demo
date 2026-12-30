import { expect, test } from '@playwright/test'
import { endCall, installAudioProbe, installVoiceInput, openAndStart, speak, waitForSpeaking } from './support'

// Controlled recognition and microphone samples; real Web Audio, LLM, TTS, and avatar.
test('one start click submits after a brief silence and resumes after each answer', async ({ page, context }) => {
  test.setTimeout(240_000)
  await installVoiceInput(page, context)
  const requests: Array<{ text: string; sessionId: string; requestId: string }> = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat') requests.push(request.postDataJSON())
  })
  await openAndStart(page)
  try {
    await expect(page.getByRole('button')).toHaveCount(2)
    await page.waitForTimeout(1200)
    expect(requests).toHaveLength(0)
    for (const [index, text] of ['你怎么理解喜欢一个人，却不想回到原来的关系里？', '那过去那些好的日子，还算数吗？'].entries()) {
      await speak(page, text)
      await page.waitForTimeout(400)
      expect(requests).toHaveLength(index)
      await expect.poll(() => requests.length, { timeout: 5000 }).toBe(index + 1)
      expect(requests[index].text).toBe(text)
      await waitForSpeaking(page)
      await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true')
      await expect(page.locator('.avatar-card')).toHaveAttribute('data-busy', 'false', { timeout: 90_000 })
      await expect(page.locator('.avatar-card')).toHaveAttribute('data-listening', 'true', { timeout: 90_000 })
      console.log('Automatic voice turn completed:', index + 1)
    }
    expect(requests[0].sessionId).toBe(requests[1].sessionId)
    expect(requests[0].requestId).not.toBe(requests[1].requestId)
    await page.screenshot({ path: 'test-results/automatic-desktop.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390)
    await page.screenshot({ path: 'test-results/automatic-mobile.png', fullPage: true })
  } finally { await endCall(page) }
  await expect.poll(() => page.evaluate(() => (window as unknown as { __automaticTest: { trackStops: number } }).__automaticTest.trackStops)).toBeGreaterThan(0)
  await expect(page.locator('.avatar-card')).toHaveAttribute('data-connection-state', 'disconnected')
  await expect(page.getByRole('button', { name: '开始后采', exact: true })).toBeEnabled()
})

test('continues after a failed turn and starts audio before the streamed reply ends', async ({ page, context }) => {
  await installVoiceInput(page, context)
  await installAudioProbe(page)
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window)
    const state = { requests: 0, finish: () => {} }
    Object.assign(window, { __chatStreamTest: state })
    window.fetch = async (input, init) => {
      if (input !== '/api/chat') return originalFetch(input, init)
      const { requestId } = JSON.parse(String(init?.body))
      const opening = '我想先把今天的感受慢慢说清楚。'
      const encoder = new TextEncoder()
      const body = new ReadableStream({ start(controller) {
        const send = (event: object) => controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'))
        if (++state.requests === 1) {
          send({ error: '测试用模型限流，请稍后重试。' })
          controller.close()
          return
        }
        send({ opening })
        state.finish = () => {
          send({ result: { reply: opening + '谢谢你来听我说这些。', requestId, llmMs: 2000 } })
          controller.close()
        }
      } })
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
  })
  await openAndStart(page)
  const card = page.locator('.avatar-card')
  try {
    await speak(page, '你现在心情怎么样？')
    await expect(page.getByRole('button', { name: '重试本轮' })).toBeVisible()
    await expect(card).toHaveAttribute('data-listening', 'true')
    await speak(page, '还有什么想说的吗？')
    const endedAt = Date.now()
    await expect(card).not.toHaveAttribute('data-error', /.+/)
    await waitForSpeaking(page)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __speechProbe: { peak: number } }).__speechProbe.peak)).toBeGreaterThan(0)
    console.log('Silence to first audio (controlled model):', Date.now() - endedAt, 'ms')
    await page.evaluate(() => (window as unknown as { __chatStreamTest: { finish(): void } }).__chatStreamTest.finish())
    await expect(card).toHaveAttribute('data-busy', 'false', { timeout: 30_000 })
    await expect(card).toHaveAttribute('data-listening', 'true', { timeout: 30_000 })
    await expect(page.getByRole('button', { name: '重试本轮' })).toHaveCount(0)
  } finally { await endCall(page) }
})

test('seven characters stop avatar playback, prompt the user, and carry their question into the next turn', async ({ page, context }) => {
  await installVoiceInput(page, context)
  const questions: string[] = []
  await page.route('**/api/chat', async (route) => {
    const { requestId, text } = route.request().postDataJSON()
    questions.push(text)
    const reply = questions.length === 1
      ? '我记得大家在一起准备演出的那段时间。我们会把每一个细节都慢慢磨一遍。忙完了再一起聊聊今天发生的事。我现在想起来，还是觉得那些日子很好。'
      : '嗯，我听到了。'
    await route.fulfill({ json: { requestId, reply, llmMs: 0 } })
  })
  await openAndStart(page)
  const card = page.locator('.avatar-card')
  const question = '我想问个新问题'
  try {
    await speak(page, '你还记得哪些事？')
    await waitForSpeaking(page)
    await expect(card).toHaveAttribute('data-listening', 'true')
    await speak(page, '我想，问个问题？')
    await page.waitForTimeout(1000)
    await expect(card).toHaveAttribute('data-conversation-state', 'playing')
    expect(questions).toHaveLength(1)

    const acknowledgement = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/tts' && response.request().postDataJSON()?.text === '嗯，你说')
    await speak(page, question)
    await expect(card).toHaveAttribute('data-conversation-state', 'idle')
    const response = await acknowledgement
    expect(response.ok()).toBe(true)
    expect(response.headers()['x-tts-provider']).toBe('cosyvoice')
    await expect(page.locator('.stage-subtitle')).toHaveText('嗯，你说。')
    await expect.poll(() => questions).toEqual(['你还记得哪些事？', question])
    await expect(card).toHaveAttribute('data-busy', 'false', { timeout: 30_000 })
    await expect(card).toHaveAttribute('data-listening', 'true')
  } finally { await endCall(page) }
})
