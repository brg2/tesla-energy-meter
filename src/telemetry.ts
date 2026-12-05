import type { Gear, Sample, SignalPatch } from './model.ts'
import { directEndpoint } from './endpoint.ts'
import type { TelemetryEndpoint } from './endpoint.ts'

const validVin = /^[A-HJ-NPR-Z0-9]{17}$/
const gearValues: Record<string, Gear> = { ShiftStateP: 'P', ShiftStateD: 'D', ShiftStateR: 'R', ShiftStateN: 'N' }
const numericSignals = {
  PackVoltage: 'voltage', PackCurrent: 'current', Odometer: 'odometer', LifetimeEnergyUsed: 'used',
  LifetimeEnergyGainedRegen: 'regen', BatteryLevel: 'soc', EnergyRemaining: 'remaining',
} as const
const meterFields = ['Gear', 'Odometer', 'PackCurrent', 'PackVoltage', 'LifetimeEnergyUsed',
  'LifetimeEnergyGainedRegen', 'BatteryLevel', 'EnergyRemaining'] as const

type MeterField = typeof meterFields[number]
type Diagnostic<T> = { value: T } | { error: string }

export interface VehicleDiagnostics {
  vehicle: Diagnostic<string>
  configured: Diagnostic<{ name: MeterField; seconds?: number }[]>
  cached: Diagnostic<{ fields: MeterField[]; latestAt?: number }>
}

export interface Vehicle {
  vin: string
  name: string
  polling: boolean
  issue: string | null
}

export type VehicleState = 'online' | 'offline' | 'asleep'
export type StreamStatus = 'connecting' | 'connected' | 'reconnecting' | 'blocked' | 'unauthorized' | 'forbidden' | 'unavailable' | 'limited'
export type LiveEvent = { at: number; state: VehicleState; cached: boolean } | { sample: Sample }

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function meterNumber(value: unknown): number | undefined {
  // Teslemetry frames can encode a numeric measurement as a decimal string.
  const numeric = typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
    ? Number(value) : value
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : undefined
}

export function parseLiveEvent(input: string, vin: string, now = Date.now()): LiveEvent | undefined {
  let raw: Record<string, unknown> | undefined
  try { raw = asObject(JSON.parse(input)) } catch { return }
  if (raw?.vin !== vin || typeof raw.createdAt !== 'string') return
  const at = Date.parse(raw.createdAt)
  if (!Number.isFinite(at) || at <= 0 || at > now + 15_000) return
  if (raw.state === 'online' || raw.state === 'offline' || raw.state === 'asleep') {
    return { at, state: raw.state, cached: raw.isCache === true }
  }
  const data = asObject(raw.data)
  // A cache snapshot is a collection of last-known values. It cannot anchor a trip.
  if (!data || raw.isCache === true) return

  const fields: SignalPatch = {}
  if (Object.hasOwn(data, 'Gear')) {
    fields.gear = (typeof data.Gear === 'string' && Object.hasOwn(gearValues, data.Gear)) ? gearValues[data.Gear] : null
  }
  for (const [wire, field] of Object.entries(numericSignals)) {
    if (!Object.hasOwn(data, wire)) continue
    const value = meterNumber(data[wire])
    // The meter uses discharge-positive current internally. The Model Y reports
    // negative pack current under load and positive current flowing into the pack.
    if (field === 'current') {
      fields.current = value === undefined ? null : -value
      continue
    }
    fields[field] = value !== undefined &&
      value >= 0 && (field !== 'soc' || value <= 100) ? value : null
  }
  return Object.keys(fields).length ? { sample: { at, fields } } : undefined
}

export function browserRequest(token: string, accept: string, signal: AbortSignal, endpoint = directEndpoint): RequestInit {
  const headers: Record<string, string> = { Authorization: 'Bearer ' + token, Accept: accept }
  if (endpoint.throughNgrok) headers['ngrok-skip-browser-warning'] = 'true'
  return {
    method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    cache: 'no-store', mode: 'cors', headers, signal,
  }
}

function statusOf(code: number): StreamStatus {
  if (code === 401) return 'unauthorized'
  if (code === 403) return 'forbidden'
  if (code === 404 || code === 402) return 'unavailable'
  if (code === 429) return 'limited'
  return 'reconnecting'
}

export const statusText: Record<StreamStatus, string> = {
  connecting: 'Connecting to Teslemetry…',
  connected: 'Waiting for vehicle telemetry',
  reconnecting: 'Connection interrupted. Retrying…',
  blocked: 'Browser connection blocked or network unavailable. Teslemetry must allow this site’s origin.',
  unauthorized: 'Teslemetry rejected this token. Check that it is active and enter it again.',
  forbidden: 'Vehicle data access was denied. Check the token scope and vehicle access.',
  unavailable: 'The selected vehicle or its streaming subscription is unavailable.',
  limited: 'Teslemetry rate limit reached. Waiting before retrying…',
}

export async function discoverVehicles(token: string, signal: AbortSignal, endpoint = directEndpoint): Promise<Vehicle[]> {
  let response: Response
  try {
    response = await fetch(endpoint.origin + '/api/metadata', browserRequest(token, 'application/json', signal, endpoint))
  } catch {
    throw new Error(endpoint.throughNgrok ? 'Could not reach the ngrok tunnel. Start it on your Mac Studio and retry.' : statusText.blocked)
  }
  if (!response.ok) throw new Error(statusText[statusOf(response.status)])

  const payload = await response.json().catch(() => null)
  const envelope = asObject(payload)
  const metadata = asObject(envelope?.response) ?? envelope
  const vehicles = asObject(metadata?.vehicles)
  if (!vehicles || !Array.isArray(metadata?.scopes)) throw new Error('Teslemetry returned unreadable vehicle metadata.')
  if (!metadata.scopes.includes('vehicle_device_data')) throw new Error(statusText.forbidden)

  return Object.entries(vehicles).flatMap(([vin, info]) => {
    const entry = asObject(info)
    if (!validVin.test(vin) || !entry || entry.access === false) return []
    return [{
      vin, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : 'Tesla · ' + vin.slice(-4),
      polling: entry.polling === true, issue: typeof entry.issue === 'string' ? entry.issue : null,
    }]
  })
}

export async function readCachedGear(vin: string, token: string, signal: AbortSignal, endpoint = directEndpoint) {
  if (!validVin.test(vin)) return
  try {
    const response = await fetch(endpoint.origin + '/api/1/vehicles/' + vin + '/telemetry?fields=Gear',
      browserRequest(token, 'application/json', AbortSignal.any([signal, AbortSignal.timeout(4_000)]), endpoint))
    if (!response.ok) { await response.body?.cancel(); return }
    const wrapper = asObject(await response.json())
    const metadata = asObject(wrapper?.response)
    if (metadata?.vin !== vin) return
    const entry = asObject(asObject(metadata.data)?.Gear)
    if (typeof entry?.createdAt !== 'string' || typeof entry.value !== 'string' ||
        !Object.hasOwn(gearValues, entry.value)) return
    const at = Date.parse(entry.createdAt)
    if (Number.isFinite(at) && at > 0) return { at, value: gearValues[entry.value] }
  } catch {
    // A missing or unavailable snapshot leaves the interruption unresolved.
  }
}

async function diagnose<T>(
  path: string, token: string, signal: AbortSignal, endpoint: TelemetryEndpoint,
  parse: (payload: Record<string, unknown>) => T | undefined,
): Promise<Diagnostic<T>> {
  try {
    const response = await fetch(endpoint.origin + path, browserRequest(token, 'application/json', signal, endpoint))
    if (!response.ok) {
      await response.body?.cancel()
      return { error: 'HTTP ' + response.status }
    }
    const wrapper = asObject(await response.json().catch(() => null))
    const payload = asObject(wrapper?.response) ?? wrapper
    const value = payload ? parse(payload) : undefined
    return value === undefined ? { error: 'Unexpected response' } : { value }
  } catch {
    return { error: 'Request could not be completed' }
  }
}

export async function inspectVehicle(
  vin: string, token: string, signal: AbortSignal, endpoint = directEndpoint,
): Promise<VehicleDiagnostics> {
  if (!validVin.test(vin)) throw new Error('Select a valid vehicle first.')
  const vehiclePath = '/api/1/vehicles/' + vin
  const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const [vehicle, configured, cached] = await Promise.all([
    diagnose('/api/metadata', token, limit, endpoint, payload => {
      const vehicles = asObject(payload.vehicles)
      if (!vehicles) return
      const vehicle = asObject(vehicles[vin])
      if (!vehicle || vehicle.access === false) return 'This token has no access to the selected vehicle.'
      if (vehicle.issue === 'streaming_toggle') return 'Enable Allow Third-Party App Data Streaming in the Tesla’s Safety settings.'
      if (vehicle.issue === 'key' || asObject(vehicle.fleet)?.paired === false) return 'Pair the Teslemetry virtual key.'
      if (vehicle.issue === 'scope' || (Array.isArray(payload.scopes) && !payload.scopes.includes('vehicle_device_data'))) {
        return 'Teslemetry is missing Vehicle data access.'
      }
      if (vehicle.issue === 'no_data') return 'Teslemetry has no Fleet Telemetry status for this vehicle yet.'
      if (vehicle.polling === true) return 'Teslemetry is using periodic polling for this vehicle.'
      return 'Teslemetry reported no vehicle setup issue.'
    }),
    diagnose('/api/config/' + vin, token, limit, endpoint, payload => {
      const fields = asObject(payload.fields)
      if (!fields) return
      return meterFields.flatMap(name => {
        if (!Object.hasOwn(fields, name)) return []
        const interval = asObject(fields[name])?.interval_seconds
        const seconds = typeof interval === 'number' && Number.isFinite(interval) ? interval : undefined
        return [{ name, seconds }]
      })
    }),
    diagnose(vehiclePath + '/telemetry?fields=' + encodeURIComponent(meterFields.join(';')), token, limit, endpoint, payload => {
      if (payload.vin !== vin) return
      const data = asObject(payload.data)
      if (!data) return
      const fields = meterFields.filter(name => {
        const entry = asObject(data[name])
        return entry?.value != null
      })
      const recent = fields.map(name => {
        const stamp = asObject(data[name])?.createdAt
        return typeof stamp === 'string' ? Date.parse(stamp) : NaN
      }).filter(at => Number.isFinite(at) && at > 0)
      return { fields, latestAt: recent.length ? Math.max(...recent) : undefined }
    }),
  ])
  return { vehicle, configured, cached }
}

// SSE records can span chunks, use different line endings, and contain comments.
export class SseParser {
  private line = ''
  private data: string[] = []
  private size = 0
  private skipLF = false
  private readonly message: (data: string) => void
  private readonly retry: (ms: number) => void

  constructor(message: (data: string) => void, retry: (ms: number) => void) {
    this.message = message
    this.retry = retry
  }

  push(chunk: string) {
    for (const character of chunk) {
      if (this.skipLF) {
        this.skipLF = false
        if (character === '\n') continue
      }
      if (character === '\n' || character === '\r') {
        this.readLine()
        this.skipLF = character === '\r'
      } else {
        this.line += character
        if (++this.size > 1_000_000) throw new Error('Oversized SSE record')
      }
    }
  }

  private readLine() {
    const line = this.line
    this.line = ''
    if (!line) {
      if (this.data.length) this.message(this.data.join('\n'))
      this.data = []
      this.size = 0
      return
    }
    if (line.startsWith(':')) {
      if (!this.data.length) this.size = 0
      return
    }
    const colon = line.indexOf(':')
    const name = colon === -1 ? line : line.slice(0, colon)
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (name === 'data') this.data.push(value)
    if (name === 'retry' && /^\d{1,9}$/.test(value)) this.retry(Number(value))
  }
}

export function retryAfter(value: string | null, now = Date.now()) {
  if (!value) return 0
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) ? Math.max(0, ms) : 0
}

export function backoff(attempt: number, random = Math.random()) {
  return Math.round(Math.min(60_000, 1000 * 2 ** Math.min(6, attempt)) * (0.75 + 0.25 * random))
}

async function wait(ms: number, signal: AbortSignal) {
  if (signal.aborted) return
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.min(ms, 2_147_483_647))
    signal.addEventListener('abort', done, { once: true })
  })
}

export async function connectLive(
  vin: string, token: string, signal: AbortSignal,
  onStatus: (status: StreamStatus) => void, onEvent: (event: LiveEvent) => void,
  options: {
    endpoint?: TelemetryEndpoint
    onOpen?: (signal: AbortSignal) => Promise<void>
    onMessage?: () => void
  } = {},
) {
  const { endpoint = directEndpoint, onOpen, onMessage } = options
  if (!validVin.test(vin)) { onStatus('unavailable'); return }
  const url = endpoint.origin + '/sse/' + vin + '?cache=true&topics=state%2Cdata'
  let failures = 0
  let serverDelay = 0
  onStatus('connecting')

  while (!signal.aborted) {
    const connection = new AbortController()
    const abortConnection = () => connection.abort()
    signal.addEventListener('abort', abortConnection, { once: true })
    const requestSignal = connection.signal
    let status: StreamStatus = 'blocked'
    let minimumDelay = 0
    let timer = setTimeout(() => connection.abort(), 12_000)
    try {
      const response = await fetch(url, browserRequest(token, 'text/event-stream', requestSignal, endpoint))
      if (!response.ok) {
        status = statusOf(response.status)
        minimumDelay = retryAfter(response.headers.get('Retry-After')) || (status === 'limited' ? 60_000 : 0)
        await response.body?.cancel()
      } else if (response.body && /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '')) {
        status = 'reconnecting'
        onStatus('connected')
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SseParser(data => {
          if (signal.aborted) return
          onMessage?.()
          const event = parseLiveEvent(data, vin)
          if (event) onEvent(event)
        }, ms => { serverDelay = ms })

        try {
          clearTimeout(timer)
          timer = setTimeout(() => connection.abort(), 120_000)
          await onOpen?.(requestSignal)
          const openedAt = Date.now()
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            clearTimeout(timer)
            timer = setTimeout(() => connection.abort(), 120_000)
            parser.push(decoder.decode(chunk.value, { stream: true }))
            if (Date.now() - openedAt >= 30_000) failures = 0
          }
        } finally {
          connection.abort()
          reader.releaseLock()
        }
      } else {
        status = 'unavailable'
        await response.body?.cancel()
      }
    } catch {
      // Fetch intentionally hides details for network and CORS errors.
    } finally {
      clearTimeout(timer)
      connection.abort()
      signal.removeEventListener('abort', abortConnection)
    }
    if (signal.aborted) return
    onStatus(status)
    if (status === 'unauthorized' || status === 'forbidden' || status === 'unavailable') return
    failures++
    await wait(Math.max(backoff(failures), serverDelay, minimumDelay), signal)
  }
}
