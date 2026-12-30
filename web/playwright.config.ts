import { defineConfig } from '@playwright/test'

// Uses the installed Chrome; no separate browser download is required.
// Both local development servers must already be running.
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: 'list',
  use: {
    channel: 'chrome',
    headless: true,
    baseURL: 'http://127.0.0.1:5173',
    viewport: { width: 1440, height: 1050 },
    screenshot: 'only-on-failure',
    trace: 'off',
    launchOptions: { args: ['--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream'] },
  },
})
