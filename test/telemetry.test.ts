import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeNgrokOrigin } from '../src/endpoint.ts'
import { backoff, browserRequest, connectLive, parseLiveEvent, readCachedGear, retryAfter, SseParser } from '../src/telemetry.ts'

const vin = '5YJYGDEE0MF000000'
const stamp = '2026-12-01T12:00:01.123456Z'
const now = Date.parse(stamp)
const event = (fields: object) => JSON.stringify({ vin, createdAt: stamp, ...fields })

test('SSE parsing handles fragmented UTF-8 input, comments and CRLF', () => {
  const data: string[] = []
  const retries: number[] = []
  const parser = new SseParser(line => data.push(line), ms => retries.push(ms))
  for (const chunk of [': keepalive\r', '\nevent: data\r\nretry: 4000\r\ndata: {"a"', ':1,\r\ndata: "b":"é"}\r\n\r', '\ndata: second\n\n']) {
    parser.push(chunk)
  }
  assert.deepEqual(data, ['{"a":1,\n"b":"é"}', 'second'])
  assert.deepEqual(retries, [4000])
})

test('valid source values use the provider timestamp and preserve null vs. absent', () => {
  assert.deepEqual(parseLiveEvent(event({ data: {
    Gear: 'ShiftStateR', PackCurrent: -14.2, PackVoltage: 400, LifetimeEnergyUsed: 51,
    BatteryLevel: 74, EnergyRemaining: 41, Odometer: 33, LifetimeEnergyGainedRegen: null, Location: [1, 2],
  } }), vin, now), {
    sample: { at: now, fields: { gear: 'R', current: 14.2, voltage: 400, used: 51, soc: 74, remaining: 41, odometer: 33, regen: null } },
  })
  assert.deepEqual(parseLiveEvent(event({ data: { Gear: 'ShiftStateInvalid', BatteryLevel: '75' } }), vin, now),
    { sample: { at: now, fields: { gear: null, soc: 75 } } })
  assert.deepEqual(parseLiveEvent(event({ state: 'asleep', isCache: true }), vin, now), { at: now, state: 'asleep', cached: true })
})

test('decimal wire readings retain precision and normalize pack-current direction without coercing invalid readings to zero', () => {
  assert.deepEqual(parseLiveEvent(event({ data: {
    Odometer: '12345.67', PackVoltage: '3.9e2', PackCurrent: '-12.25', LifetimeEnergyGainedRegen: '0',
  } }), vin, now), { sample: { at: now, fields: { odometer: 12345.67, voltage: 390, current: 12.25, regen: 0 } } })
  for (const value of ['', ' ', '0x40', '12 kW', '1e400', true, null, {}, '101', '-1']) {
    assert.deepEqual(parseLiveEvent(event({ data: { BatteryLevel: value } }), vin, now),
      { sample: { at: now, fields: { soc: null } } })
  }
})

test('cached measurements, malformed frames, foreign VINs and implausible timestamps are excluded', () => {
  assert.equal(parseLiveEvent('bad data', vin, now), undefined)
  assert.equal(parseLiveEvent(event({ data: { BatteryLevel: 74 }, isCache: true }), vin, now), undefined)
  assert.equal(parseLiveEvent(event({ vin: 'foreign', data: { Odometer: 20 } }), vin, now), undefined)
  assert.equal(parseLiveEvent(event({ createdAt: 'yesterday', data: { Odometer: 20 } }), vin, now), undefined)
  assert.equal(parseLiveEvent(event({ data: { BatteryLevel: 74 } }), vin, now - 16_000), undefined)
})

test('request uses a header and suppresses redirects, cookies, browser cache and referrer', () => {
  const init = browserRequest('test-only-token', 'text/event-stream', new AbortController().signal)
  assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-only-token')
  assert.equal(init.method, 'GET')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.redirect, 'error')
  assert.equal(init.mode, 'cors')
  assert.equal(init.cache, 'no-store')
  assert.equal(init.referrerPolicy, 'no-referrer')
  assert.equal(new Headers(init.headers).has('ngrok-skip-browser-warning'), false)
})

test('only an exact HTTPS ngrok origin can be configured for the Mac route', () => {
  assert.equal(normalizeNgrokOrigin('https://meter.ngrok-free.dev/'), 'https://meter.ngrok-free.dev')
  assert.equal(normalizeNgrokOrigin('https://meter.ngrok.app'), 'https://meter.ngrok.app')
  for (const invalid of [
    'http://meter.ngrok-free.dev', 'https://example.com', 'https://meter.ngrok-free.dev.example.com',
    'https://meter.ngrok-free.dev/path', 'https://meter.ngrok-free.dev:444',
    'https://meter.ngrok-free.dev?token=dummy', 'https://user@meter.ngrok-free.dev',
  ]) assert.equal(normalizeNgrokOrigin(invalid), undefined, invalid)
})

test('Mac route sends Bearer and the ngrok browser header to the configured endpoint', async t => {
  const endpoint = { origin: 'https://meter.ngrok-free.dev', throughNgrok: true }
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(url, endpoint.origin + '/sse/' + vin + '?cache=true&topics=state%2Cdata')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('Authorization'), 'Bearer test-only-token')
    assert.equal(headers.get('ngrok-skip-browser-warning'), 'true')
    return Promise.resolve(new Response(null, { status: 401 }))
  })
  const statuses: string[] = []
  await connectLive(vin, 'test-only-token', new AbortController().signal, status => statuses.push(status),
    () => assert.fail(), { endpoint })
  assert.deepEqual(statuses, ['connecting', 'unauthorized'])
})
test('retry policy caps exponential delays and accepts server seconds or HTTP dates', () => {
  assert.equal(backoff(1, 1), 2000)
  assert.equal(backoff(2, 1), 4000)
  assert.equal(backoff(500, 1), 60_000)
  assert.equal(retryAfter('7'), 7000)
  assert.equal(retryAfter('Tue, 01 Dec 2026 12:00:11 GMT', now), 9_877)
  assert.equal(retryAfter('invalid'), 0)
})

test('a rejected token ends the stream and receives a specific safe status', async t => {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', (url: string) => {
    calls.push(url)
    return Promise.resolve(new Response('request details', { status: 401 }))
  })
  const statuses: string[] = []
  const signal = new AbortController().signal
  await connectLive(vin, 'dummy-token', signal, status => statuses.push(status), () => assert.fail())
  assert.deepEqual(statuses, ['connecting', 'unauthorized'])
  assert.equal(calls.length, 1)
  assert.ok(calls[0].startsWith('https://api.teslemetry.com/sse/' + vin))
  assert.ok(!calls[0].includes('dummy-token'))
})

test('gap lookup uses the documented timestamped Gear field only', async t => {
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.teslemetry.com/api/1/vehicles/' + vin + '/telemetry?fields=Gear')
    assert.equal(init.method, 'GET')
    return Promise.resolve(Response.json({ response: { vin, data: { Gear: { value: 'ShiftStateD', createdAt: stamp } } } }))
  })
  assert.deepEqual(await readCachedGear(vin, 'dummy-token', new AbortController().signal), { at: now, value: 'D' })
})

test('an ended SSE stream reconnects and abort cancels the pending retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  t.mock.method(globalThis, 'fetch', () => {
    attempts++
    return Promise.resolve(new Response(': heartbeat\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
  })
  const statuses: string[] = []
  const stop = new AbortController()
  const running = connectLive(vin, 'dummy-token', stop.signal, status => statuses.push(status), () => assert.fail())
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['connecting', 'connected', 'reconnecting'])
  assert.equal(attempts, 1)
  t.mock.timers.tick(2000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(attempts, 2)
  stop.abort()
  await running
  t.mock.timers.tick(60_000)
  assert.equal(attempts, 2)
})
