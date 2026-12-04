import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const vin = '5YJYGDEE0MF000000'
const fakeToken = 'fixture-only-credential'

async function savedCredential(page: Page) {
  return page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const opening = indexedDB.open('tesla-energy-meter-v1', 1)
    opening.onerror = () => reject(opening.error)
    opening.onsuccess = () => {
      const db = opening.result
      const request = db.transaction('credentials').objectStore('credentials').get('teslemetry')
      request.onsuccess = () => { db.close(); resolve(request.result) }
      request.onerror = () => { db.close(); reject(request.error) }
    }
  }))
}

test('simulated cost and regen update, landscape fits, history persists and CSV downloads', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-01T12:00:00Z') })
  await page.goto('/')
  await page.getByRole('button', { name: 'Try simulation' }).click()
  await page.getByRole('button', { name: 'Start demo trip' }).click()
  await page.clock.runFor(26_000)
  await expect(page.getByTestId('trip-cost')).not.toHaveText(/\$0\.00|—/)
  await expect(page.getByText('Regenerative power')).toBeVisible()
  await page.clock.runFor(4500)
  await expect(page.locator('dl.metric-grid .positive').filter({ hasText: 'Energy recovered' })).toBeVisible()

  await page.setViewportSize({ width: 852, height: 393 })
  await expect(page.getByText('Current trip cost')).toBeVisible()
  const sizes = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth }))
  expect(sizes.content).toBeLessThanOrEqual(sizes.width)

  await page.getByRole('button', { name: 'End demo trip' }).click()
  await page.getByRole('button', { name: 'History' }).click()
  await expect(page.locator('.trip')).toHaveCount(1)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe('tesla-energy-meter-demo.csv')
  const csv = await readFile(await file.path(), 'utf8')
  expect(csv).toContain('regen_kwh')
  expect(csv).toContain('"demo"')

  await page.reload()
  await page.getByRole('button', { name: 'History' }).click()
  await expect(page.locator('.trip')).toHaveCount(1)
  await page.getByRole('button', { name: 'Vehicle', exact: true }).click()
  await expect(page.getByText('No completed trips yet.')).toBeVisible()
})

test('production shell installs a service worker, reopens offline and functions in simulation', async ({ page, context }) => {
  await page.goto('/')
  const manifest = await page.request.get('./manifest.webmanifest')
  expect((await manifest.json()).display).toBe('standalone')
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'What does this drive cost?' })).toBeVisible()
  await page.getByRole('button', { name: 'Try simulation' }).click()
  await page.getByRole('button', { name: 'Start demo trip' }).click()
  await expect(page.getByText('Current trip cost')).toBeVisible()
})

test.describe('teslemetry fixtures', () => {
  test.use({ serviceWorkers: 'block' })

  test('mock provider uses restricted Bearer credentials, read-only SSE and correct net cost', async ({ page }) => {
    const requests: { method: string; url: string; auth: string | null }[] = []
    await page.route('https://api.teslemetry.com/**', async route => {
      const request = route.request()
      const url = new URL(request.url())
      const headers = {
        'Access-Control-Allow-Origin': 'http://localhost:4173',
        'Access-Control-Allow-Headers': 'authorization',
        'Access-Control-Allow-Methods': 'GET',
      }
      if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return }
      requests.push({ method: request.method(), url: request.url(), auth: await request.headerValue('authorization') })
      if (url.pathname === '/api/metadata') {
        await route.fulfill({ headers, json: { scopes: ['vehicle_device_data'], vehicles: { [vin]: { name: 'Test Model Y', access: true } } } })
        return
      }
      if (url.pathname !== '/sse/' + vin) {
        await route.fulfill({ status: 404, headers })
        return
      }
      const start = Date.now() - 8000
      const frames = [
        { Gear: 'ShiftStateP', LifetimeEnergyUsed: 40, LifetimeEnergyGainedRegen: 4, Odometer: 150 },
        { Gear: 'ShiftStateD', LifetimeEnergyUsed: 55, LifetimeEnergyGainedRegen: 5, Odometer: 150 },
        { LifetimeEnergyUsed: 57, LifetimeEnergyGainedRegen: 5.5, Odometer: 152 },
        { Gear: 'ShiftStateP', LifetimeEnergyUsed: 57, LifetimeEnergyGainedRegen: 5.5, Odometer: 152, BatteryLevel: 78, EnergyRemaining: 43.2 },
      ]
      await route.fulfill({
        headers,
        contentType: 'text/event-stream',
        body: frames.map((data, i) => 'data: ' + JSON.stringify({ vin, createdAt: new Date(start + i * 1000).toISOString(), data }) + '\r\n\r\n').join(''),
      })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Set up live meter' }).click()
    await page.getByLabel('Electricity USD / kWh').fill('0.20')
    await page.getByLabel('Charging efficiency').fill('80')
    await page.getByLabel('Gasoline').fill('3.50')
    await page.getByLabel('Comparison vehicle').fill('25')
    await page.getByLabel('Access token', { exact: true }).fill(fakeToken)
    await expect(page.getByRole('button', { name: 'Find vehicles' })).toBeEnabled()
    await page.getByText('I created a token with only Vehicle data enabled.').click()
    await page.getByRole('button', { name: 'Find vehicles' }).click()
    await expect(page.getByRole('combobox', { name: 'Vehicle', exact: true })).toHaveValue(vin)
    await page.getByRole('button', { name: 'Save settings' }).click()
    await expect(page.getByTestId('trip-cost')).toHaveText('$0.38')
    await expect(page.getByText('1.500')).toBeVisible()
    await expect(page.getByText('0.500')).toBeVisible()
    expect(await savedCredential(page)).toBeUndefined()
    expect(requests.length).toBeGreaterThanOrEqual(2)
    for (const request of requests) {
      expect(request.method).toBe('GET')
      expect(request.url).not.toContain(fakeToken)
      expect(request.auth).toBe('Bearer ' + fakeToken)
    }
    await page.reload()
    await expect(page.getByText('Token required')).toBeVisible()
    await expect(page.getByTestId('trip-cost')).toHaveText('$0.38')
  })

  test('remembered credentials can be removed, and erasing returns to onboarding', async ({ page }) => {
    await page.route('https://api.teslemetry.com/**', route => route.fulfill({
      status: route.request().method() === 'OPTIONS' ? 204 : 401,
      headers: {
        'Access-Control-Allow-Origin': 'http://localhost:4173',
        'Access-Control-Allow-Headers': 'authorization',
        'Access-Control-Allow-Methods': 'GET',
      },
    }))
    await page.goto('/')
    await page.getByRole('button', { name: 'Set up live meter' }).click()
    await page.getByLabel('Vehicle VIN').fill(vin)
    await page.getByLabel('Access token', { exact: true }).fill(fakeToken)
    await page.getByText('I created a token with only Vehicle data enabled.').click()
    await page.getByLabel('Remember token on this device').check()
    await page.getByRole('button', { name: 'Save settings' }).click()
    await expect(page.getByText('Teslemetry rejected this token.', { exact: false }).first()).toBeVisible()
    await expect.poll(() => savedCredential(page)).toBe(fakeToken)
    await page.reload()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Remove credentials' }).click()
    await expect.poll(() => savedCredential(page)).toBeUndefined()
    await page.getByRole('button', { name: 'Erase local data' }).click()
    await page.getByRole('button', { name: 'Erase trips, settings and token' }).click()
    await expect(page.getByRole('heading', { name: 'What does this drive cost?' })).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: 'What does this drive cost?' })).toBeVisible()
  })
})
