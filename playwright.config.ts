import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  workers: 1,
  retries: 0,
  reporter: 'list',
  projects: process.env.PLAYWRIGHT_WEBKIT === '1'
    ? [{ name: 'iPhone WebKit', use: { ...devices['iPhone 15'] } }]
    : [{ name: 'iPhone Chromium', use: { ...devices['iPhone 15'], browserName: 'chromium' } }],
  use: { baseURL: 'http://localhost:4173', acceptDownloads: true },
  webServer: {
    command: 'npm run preview -- --strictPort',
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
  },
})
