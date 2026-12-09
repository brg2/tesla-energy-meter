import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { normalizeNgrokOrigin } from '../src/endpoint.ts'

declare global {
  interface Window {
    testOpenStream(): void
    testSendFrame(payload: object): void
  }
}

const vin = '5YJYGDEE0MF000000'
const fakeToken = 'fixture-only-credential'
const relayOrigin = normalizeNgrokOrigin(process.env.VITE_TESLA_METER_NGROK_URL)

async function savedCredential(page: Page) {
  return page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const opening = indexedDB.open('tesla-energy-meter-v1')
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
  const connection = page.getByRole('region', { name: 'Teslemetry connection' })
  await expect(connection.getByText('Connection details', { exact: true })).toBeVisible()
  await expect(connection.getByRole('status')).toHaveText('Live setup incomplete')
  await page.getByRole('button', { name: 'Try simulation' }).click()
  await expect(connection.getByText('Connection details', { exact: true })).toBeVisible()
  await expect(connection.getByRole('status')).toHaveText('Simulation · live stream inactive')
  await page.getByRole('button', { name: 'Start demo trip' }).click()
  await page.clock.runFor(26_000)
  await expect(page.getByTestId('trip-cost')).not.toHaveText(/\$0\.00|—/)
  await expect(page.getByTestId('power-gauge')).toBeVisible()
  await expect(page.getByTestId('battery-indicator')).toBeVisible()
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

  test('Mac Studio connection selects the configured tunnel and keeps the token in a header', async ({ page }) => {
    test.skip(!relayOrigin, 'This build has no configured Mac Studio tunnel.')
    const requests: { url: string; method: string; auth: string | null; skip: string | null }[] = []
    await page.route(relayOrigin + '/**', async route => {
      const request = route.request()
      const headers = {
        'Access-Control-Allow-Origin': 'http://localhost:4173',
        'Access-Control-Allow-Headers': 'authorization,ngrok-skip-browser-warning',
        'Access-Control-Allow-Methods': 'GET',
      }
      if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return }
      requests.push({
        url: request.url(), method: request.method(), auth: await request.headerValue('authorization'),
        skip: await request.headerValue('ngrok-skip-browser-warning'),
      })
      if (new URL(request.url()).pathname === '/api/metadata') {
        await route.fulfill({ headers, json: { scopes: ['vehicle_device_data'], vehicles: { [vin]: { name: 'Test Tesla', access: true } } } })
      } else {
        await route.fulfill({ headers, status: 401 })
      }
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Set up live meter' }).click()
    await page.getByLabel('Connection route').selectOption('ngrok')
    await page.getByLabel('Access token', { exact: true }).fill(fakeToken)
    await page.getByText('I created a token with only Vehicle data enabled.').click()
    await page.getByRole('button', { name: 'Find vehicles' }).click()
    await expect(page.getByRole('combobox', { name: 'Vehicle', exact: true })).toHaveValue(vin)
    await page.getByRole('button', { name: 'Save settings' }).click()
    const connection = page.getByRole('region', { name: 'Teslemetry connection' })
    await expect(connection.getByRole('status')).toHaveText('Token rejected')
    await connection.getByText('Connection details', { exact: true }).click()
    await expect(connection.getByText('Mac Studio via ngrok')).toBeVisible()
    expect(requests.map(request => new URL(request.url).pathname)).toEqual(['/api/metadata', '/sse/' + vin])
    for (const request of requests) {
      expect(request.method).toBe('GET')
      expect(request.auth).toBe('Bearer ' + fakeToken)
      expect(request.skip).toBe('true')
      expect(request.url).not.toContain(fakeToken)
    }
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page.getByLabel('Connection route')).toHaveValue('ngrok')
  })

  test('connection details distinguish browser failure, an open stream, live readings and stale data', async ({ page }) => {
    await page.clock.install()
    await page.addInitScript(() => {
      const realFetch = window.fetch.bind(window)
      let permitStream = false
      let controller: ReadableStreamDefaultController<Uint8Array>
      Object.assign(window, {
        testOpenStream() { permitStream = true },
        testSendFrame(payload: object) {
          const data = JSON.stringify({ createdAt: new Date().toISOString(), ...payload })
          controller.enqueue(new TextEncoder().encode('data: ' + data + '\n\n'))
        },
      })
      window.fetch = async (input, init) => {
        if (typeof input !== 'string' || !input.startsWith('https://api.teslemetry.com/sse/')) return realFetch(input, init)
        if (!permitStream) throw new TypeError('Test browser failure')
        const body = new ReadableStream<Uint8Array>({ start(active) { controller = active } })
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      }
    })

    await page.goto('/')
    await page.getByRole('button', { name: 'Set up live meter' }).click()
    await page.getByLabel('Electricity USD / kWh').fill('0.50')
    await page.getByLabel('Charging efficiency').fill('100')
    await page.getByLabel('Vehicle VIN').fill(vin)
    await page.getByLabel('Access token', { exact: true }).fill(fakeToken)
    await page.getByText('I created a token with only Vehicle data enabled.').click()
    await page.getByRole('button', { name: 'Save settings' }).click()
    const panel = page.getByRole('region', { name: 'Teslemetry connection' })
    const status = panel.getByRole('status')
    await expect(status).toHaveText('Connection blocked or unreachable')
    await panel.getByText('Connection details', { exact: true }).click()
    await expect(panel.getByText('Loaded for this session')).toBeVisible()
    await expect(panel.getByText('Browser could not open the stream')).toBeVisible()
    await expect(panel.getByRole('link', { name: 'Browser test' })).toHaveAttribute('target', '_blank')
    await page.evaluate(() => window.testOpenStream())
    await panel.getByRole('button', { name: 'Retry connection' }).click()
    await expect(status).toHaveText('Stream open · waiting for readings')
    await expect(panel.getByText('Open, authenticated')).toBeVisible()

    const send = (payload: object) => page.evaluate(payload => window.testSendFrame(payload), payload)
    await send({ vin, state: 'asleep', isCache: true })
    await expect(status).toHaveText('Stream open · vehicle asleep')
    await send({ vin, isCache: true, data: { BatteryLevel: 83 } })
    await send({ vin, data: { Gear: null } })
    await expect(panel.getByText('Invalid value reported')).toBeVisible()
    await expect(status).toHaveText('Stream open · vehicle asleep')
    await expect(panel.locator('dt').filter({ hasText: 'Stream messages received' }).locator('xpath=following-sibling::dd[1]')).toHaveText('3')

    await page.clock.runFor(100)
    await send({ vin, data: { Gear: 'ShiftStateP', BatteryLevel: 83, PackVoltage: 400, Odometer: 130 } })
    await expect(status).toHaveText('Receiving live vehicle data')
    await expect(panel.getByText('One of two fields received')).toBeVisible()
    const reading = page.locator('.last-update time')
    await expect(reading).toHaveAttribute('datetime', /T/)
    await page.clock.runFor(1000)
    await send({ vin, data: { Gear: 'ShiftStateD', VehicleSpeed: '42.2', PackCurrent: '-90', PackVoltage: 400 } })
    await expect(page.getByRole('img', { name: 'Battery discharge 36.0 kW' })).toBeVisible()
    const speed = page.locator('.hero-detail .metric').filter({ hasText: 'Vehicle speed' }).locator('dd')
    await expect(speed).toHaveText('42mph')
    await page.clock.runFor(10_000)
    await expect(speed).toHaveText('—mph')
    await send({ vin, data: { PackCurrent: -90, PackVoltage: 400 } })
    await expect(page.getByTestId('trip-cost')).toHaveText('$0.05')
    await page.clock.runFor(1000)
    await send({ vin, data: { PackCurrent: 90, PackVoltage: 400 } })
    await expect(page.getByRole('img', { name: 'Regenerative power 36.0 kW' })).toBeVisible()
    await page.clock.runFor(4000)
    await send({ vin, data: { PackCurrent: 90, PackVoltage: 400 } })
    await expect(page.getByTestId('trip-cost')).toHaveText('$0.03')
    await page.clock.runFor(1000)
    await send({ vin, data: { Gear: 'ShiftStateP', BatteryLevel: 83 } })
    // The single bidirectional dial keeps its label while the session is active in Park.
    await expect(page.getByRole('img', { name: 'Regenerative power 36.0 kW' })).toBeVisible()
    // Send a driving sample to confirm the session survived the P
    await page.clock.runFor(1000)
    await send({ vin, data: { PackCurrent: -90, PackVoltage: 400 } })
    await expect(page.getByRole('img', { name: 'Battery discharge 36.0 kW' })).toBeVisible()
    await page.clock.fastForward(76_000)
    await expect(status).toHaveText('Stream open · readings stale')
    await expect(reading).toHaveAttribute('datetime', /T/)
  })

  test('vehicle setup check distinguishes provider configuration, cached fields and live readings', async ({ page }) => {
    const calls: string[] = []
    await page.route('https://api.teslemetry.com/**', async route => {
      const request = route.request()
      const url = new URL(request.url())
      const headers = {
        'Access-Control-Allow-Origin': 'http://localhost:4173',
        'Access-Control-Allow-Headers': 'authorization',
        'Access-Control-Allow-Methods': 'GET',
      }
      if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return }
      expect(request.method()).toBe('GET')
      expect(request.url()).not.toContain(fakeToken)
      expect(await request.headerValue('authorization')).toBe('Bearer ' + fakeToken)

      if (url.pathname === '/api/metadata') {
        calls.push(url.pathname)
        await route.fulfill({ headers, json: { vehicles: { [vin]: { access: true, issue: 'streaming_toggle' } } } })
      } else if (url.pathname === '/api/config/' + vin) {
        calls.push(url.pathname)
        await route.fulfill({ headers, json: { fields: { BatteryLevel: { interval_seconds: 60 }, Location: {} } } })
      } else if (url.pathname.endsWith('/telemetry')) {
        calls.push(url.pathname)
        expect(url.searchParams.get('fields')).toContain('Gear;Odometer;PackCurrent;PackVoltage')
        expect(url.searchParams.get('fields')).not.toContain('Location')
        await route.fulfill({
          headers,
          json: { response: { vin, data: { BatteryLevel: { value: 75, createdAt: '2026-12-01T12:00:00Z' } } } },
        })
      } else {
        await route.fulfill({ headers, status: 503 })
      }
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Set up live meter' }).click()
    await page.getByLabel('Vehicle VIN').fill(vin)
    await page.getByLabel('Access token', { exact: true }).fill(fakeToken)
    await page.getByText('I created a token with only Vehicle data enabled.').click()
    await page.getByRole('button', { name: 'Save settings' }).click()
    const connection = page.getByRole('region', { name: 'Teslemetry connection' })
    await connection.getByText('Connection details', { exact: true }).click()
    await connection.getByRole('button', { name: 'Check vehicle setup' }).click()
    await expect(connection.getByText(/Enable Allow Third-Party App Data Streaming/)).toBeVisible()
    await expect(connection.getByText('BatteryLevel (60 s)', { exact: true })).toBeVisible()
    await expect(connection.getByText('BatteryLevel', { exact: true })).toBeVisible()
    await expect(connection.getByText(/Adding PackCurrent and PackVoltage, or both energy counters/)).toBeVisible()
    await expect(connection.getByText('Location', { exact: true })).toHaveCount(0)
    await expect(connection.getByText('Receiving live vehicle data')).toHaveCount(0)
    expect(calls.sort()).toEqual(['/api/1/vehicles/' + vin + '/telemetry', '/api/config/' + vin, '/api/metadata'])
  })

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
    const connection = page.getByRole('region', { name: 'Teslemetry connection' })
    await expect(connection.getByRole('status')).toHaveText('Token rejected')
    await connection.getByText('Connection details', { exact: true }).click()
    await expect(connection.getByText('Authentication failed (HTTP 401)')).toBeVisible()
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

test('v1 power history and interrupted live trackers use the corrected sign exactly once', async ({ page }) => {
  await page.goto('/connectivity.html')
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('tesla-energy-meter-v1', 1)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore('settings')
      db.createObjectStore('credentials')
      const trips = db.createObjectStore('trips', { keyPath: 'id' })
      const trackers = db.createObjectStore('trackers')
      const energy = { used: 0, regen: 0.018, cost: -0.0036, usedIntervals: 2, regenIntervals: 3, lastUsedAt: 1, lastRegenAt: 2 }
      const trip = { id: 'one', method: 'power', source: 'live', energy }
      trips.put(trip)
      trips.put({ ...trip, id: 'two', method: 'counters' })
      trips.put({ ...trip, id: 'three', source: 'demo' })
      trackers.put({ readings: { current: { at: 1, value: -3 } }, lastTrip: trip,
        active: { ...trip, powerEnergy: energy, meters: { power: { at: 2, value: -1.1 } } } }, 'live:test')
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve() }
  }))
  for (let visit = 0; visit < 2; visit++) {
    await page.goto('/')
    await expect(page.getByRole('button', { name: 'Set up live meter' })).toBeVisible()
    const data = await page.evaluate(() => new Promise<Record<string, number>>((resolve, reject) => {
      const open = indexedDB.open('tesla-energy-meter-v1')
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction(['trips', 'trackers'])
        const trips = tx.objectStore('trips').getAll()
        const stored = tx.objectStore('trackers').get('live:test')
        tx.oncomplete = () => {
          db.close()
          const [power, demo, counter] = trips.result
          const { readings, active, lastTrip } = stored.result
          resolve({ cost: power.energy.cost, used: power.energy.used, regen: power.energy.regen,
            intervals: power.energy.usedIntervals, lastUsed: power.energy.lastUsedAt,
            demoCost: demo.energy.cost, counterCost: counter.energy.cost,
            current: readings.current.value, baseline: active.meters.power.value,
            activeCost: active.energy.cost, powerCost: active.powerEnergy.cost, lastCost: lastTrip.energy.cost })
        }
      }
    }))
    expect(data).toEqual({ cost: 0.0036, used: 0.018, regen: 0, intervals: 3, lastUsed: 2,
      demoCost: -0.0036, counterCost: -0.0036, current: 3, baseline: 1.1,
      activeCost: 0.0036, powerCost: 0.0036, lastCost: 0.0036 })
  }
})
