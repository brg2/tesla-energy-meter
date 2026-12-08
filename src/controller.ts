import { createDemo } from './demo.ts'
import { endpointFor } from './endpoint-config.ts'
import { defaultSettings, demoPricing } from './model.ts'
import type { Pricing, Sample, Settings, Signals, Tracker, Trip } from './model.ts'
import { openStorage } from './storage.ts'
import type { LocalStorage } from './storage.ts'
import { connectLive, inspectVehicle } from './telemetry.ts'
import type { StreamStatus, VehicleState } from './telemetry.ts'
import {
  emptyTracker, endUnobserved, interrupt, recordSample, resetTrip, startSession, TELEMETRY_STALE_MS,
} from './trips.ts'

export interface ViewState {
  ready: boolean
  busy: boolean
  settings: Settings
  tracker: Tracker
  trips: Trip[]
  hasToken: boolean
  remembersToken: boolean
  online: boolean
  tabLocked: boolean
  storageError: string
  transport: StreamStatus | 'idle'
  vehicleState?: VehicleState
  speed?: { at: number; mph: number | null }
  lastLiveReadingAt?: number
  lastSeenLiveAt?: number
  streamMessages: number
  liveFields: Partial<Record<keyof Signals, 'received' | 'invalid'>>
  now: number
}

export class MeterController {
  private state: ViewState = {
    ready: false, busy: false, settings: defaultSettings, tracker: emptyTracker(), trips: [],
    hasToken: false, remembersToken: false, online: navigator.onLine, tabLocked: false,
    storageError: '', transport: 'idle', liveFields: {}, streamMessages: 0, now: Date.now(),
  }
  private listeners = new Set<() => void>()
  private storage?: LocalStorage
  private token = ''
  private key = ''
  private stream?: AbortController
  private demo?: ReturnType<typeof createDemo>
  private demoTimer?: ReturnType<typeof setInterval>
  private trackerCache = new Map<string, Tracker>()
  private lastStateAt = 0
  private sectionEpoch = 0

  constructor() {
    window.addEventListener('online', this.network)
    window.addEventListener('offline', this.network)
    document.addEventListener('visibilitychange', this.visibility)
    window.addEventListener('pagehide', () => this.pauseLive())
    window.addEventListener('pageshow', () => {
      if (!document.hidden && !this.stream) this.startLive()
    })
    setInterval(() => {
      const now = Date.now()
      if (this.state.settings.mode === 'live' && this.state.tracker.active &&
          !this.state.tracker.active.awaitingGear && this.state.lastLiveReadingAt &&
          now - this.state.lastLiveReadingAt > TELEMETRY_STALE_MS) this.updateTracker(interrupt(this.state.tracker))
      this.change({ now })
    }, 1000)
    void this.initialize()
  }

  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private change(patch: Partial<ViewState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private async initialize() {
    if (navigator.locks) {
      await new Promise<void>(resolve => {
        void navigator.locks.request('tesla-energy-meter-writer', { ifAvailable: true }, async lock => {
          if (!lock) this.change({ tabLocked: true })
          resolve()
          if (lock) await new Promise<void>(() => {})
        }).catch(() => resolve())
      })
    }
    try {
      this.storage = await openStorage()
      const [settings, token, trips] = await Promise.all([
        this.storage.readSettings(), this.storage.readToken(), this.storage.readTrips(),
      ])
      this.token = token ?? ''
      this.change({ settings: settings ?? defaultSettings, trips, hasToken: !!token, remembersToken: !!token })
    } catch {
      this.storageFailure()
    }
    await this.select(this.state.settings)
    this.change({ ready: true })
  }

  private storageFailure = () => {
    this.change({ storageError: 'Local storage is unavailable. Recent changes may be lost when this page closes.' })
  }

  private pricing(settings = this.state.settings): Pricing {
    const from = settings.mode === 'demo'
      ? { ...settings, rate: settings.rate ?? demoPricing.rate, gasoline: settings.gasoline ?? demoPricing.gasoline, mpg: settings.mpg ?? demoPricing.mpg }
      : settings
    const { rate, efficiency, timeRates, gasoline, mpg, timeZone } = from
    return { rate, efficiency, timeRates, gasoline, mpg, timeZone }
  }

  private updateTracker(next: Tracker) {
    if (next === this.state.tracker || !this.key) return
    const prior = this.state.tracker.lastTrip
    const finished = next.lastTrip && (next.lastTrip.id !== prior?.id || next.lastTrip.distance !== prior.distance)
      ? next.lastTrip : undefined
    const trips = finished ? [finished, ...this.state.trips.filter(trip => trip.id !== finished.id)] : this.state.trips
    this.trackerCache.set(this.key, next)
    if (!this.state.tabLocked) void this.storage?.saveTracker(this.key, next, finished).catch(this.storageFailure)
    this.change({ tracker: next, trips })
  }

  private received(sample: Sample) {
    const { settings, tracker, tabLocked } = this.state
    if (tabLocked || settings.mode === 'setup') return
    // Speed is display-only. It must never start, resume or extend a trip.
    if (sample.fields.speed !== undefined) {
      const { speed, ...fields } = sample.fields
      if (sample.at > (this.state.speed?.at ?? 0)) {
        this.change({ speed: { at: sample.at, mph: speed }, now: Date.now() })
      }
      if (!Object.keys(fields).length) return
      sample = { at: sample.at, fields }
    }
    const next = recordSample(tracker, sample, settings.mode, this.key, this.pricing())
    if (next === tracker) return
    if (settings.mode === 'live') {
      const liveFields = { ...this.state.liveFields }
      let sawReading = false
      for (const field of Object.keys(sample.fields) as (keyof Signals)[]) {
        if (next.readings[field]?.at !== sample.at || tracker.readings[field]?.at === sample.at) continue
        const valid = sample.fields[field] != null
        liveFields[field] = valid ? 'received' : 'invalid'
        sawReading ||= valid
      }
      this.change({
        liveFields, now: Date.now(),
        ...(sawReading ? { lastLiveReadingAt: sample.at, lastSeenLiveAt: sample.at, vehicleState: 'online' as const } : {}),
      })
    } else {
      this.change({ now: Date.now() })
    }
    this.updateTracker(next)
  }

  private closeStream() {
    this.stream?.abort()
    this.stream = undefined
  }

  private pauseLive() {
    this.closeStream()
    if (this.state.settings.mode === 'live' && this.key) {
      this.updateTracker(interrupt(this.state.tracker))
      this.change({ transport: 'idle', speed: undefined, lastLiveReadingAt: undefined, liveFields: {}, vehicleState: undefined })
    }
  }

  private network = () => {
    this.change({ online: navigator.onLine })
    if (this.state.settings.mode !== 'live') return
    if (navigator.onLine && !document.hidden) this.startLive()
    else this.pauseLive()
  }

  private visibility = () => {
    if (this.state.settings.mode === 'demo') {
      if (document.hidden) this.stopDemoTimer()
      else if (this.demo && !this.demoTimer) this.startDemoTimer()
      return
    }
    if (document.hidden) this.pauseLive()
    else this.startLive()
  }

  private startLive() {
    const { settings, online, tabLocked, busy } = this.state
    const endpoint = endpointFor(settings.connectionRoute)
    if (!endpoint || settings.mode !== 'live' || !settings.vin || !this.token || !online ||
        tabLocked || busy || document.hidden || this.stream) return

    const session = new AbortController()
    this.stream = session
    this.lastStateAt = 0
    void connectLive(settings.vin, this.token, session.signal, transport => {
      if (session.signal.aborted) return
      if (transport !== 'connecting' && transport !== 'connected') {
        this.updateTracker(interrupt(this.state.tracker))
        this.change({ vehicleState: undefined, speed: undefined, lastLiveReadingAt: undefined, liveFields: {} })
      }
      this.change(transport === 'connected' ? { transport, streamMessages: 0 } : { transport })
    }, event => {
      if ('sample' in event) {
        if (Date.now() - event.sample.at > TELEMETRY_STALE_MS) return
        this.received(event.sample)
        if (this.state.lastLiveReadingAt === event.sample.at) {
          this.lastStateAt = Math.max(this.lastStateAt, event.sample.at)
        }
        return
      }
      if (event.at < this.lastStateAt) return
      this.lastStateAt = event.at
      this.change({ vehicleState: event.state })
      if (event.state !== 'online' && !event.cached) this.updateTracker(endUnobserved(this.state.tracker))
    }, {
      endpoint,
      onMessage: () => this.change({ streamMessages: this.state.streamMessages + 1 }),
    }).catch(() => {
      if (!session.signal.aborted) this.change({ transport: 'blocked', speed: undefined, lastLiveReadingAt: undefined, liveFields: {} })
    }).finally(() => {
      if (session === this.stream) this.stream = undefined
    })
  }

  private stopDemoTimer() {
    if (this.demoTimer) clearInterval(this.demoTimer)
    this.demoTimer = undefined
  }

  private startDemoTimer() {
    if (document.hidden) return
    this.demoTimer = setInterval(() => {
      if (this.demo) this.received(this.demo.frame(Date.now()))
    }, 1000)
  }

  private async select(settings: Settings) {
    const epoch = ++this.sectionEpoch
    const key = settings.mode === 'demo' ? 'demo' : settings.mode === 'live' && settings.vin ? 'live:' + settings.vin : ''
    this.pauseLive()
    this.stopDemoTimer()
    this.demo = undefined
    this.key = ''
    this.change({
      settings, tracker: emptyTracker(), transport: 'idle', vehicleState: undefined,
      speed: undefined, lastLiveReadingAt: undefined, lastSeenLiveAt: undefined, liveFields: {}, busy: true,
    })
    const tracker = key ? this.trackerCache.get(key) ??
      await this.storage?.readTracker(key).catch(() => { this.storageFailure(); return undefined }) : undefined
    if (epoch !== this.sectionEpoch) return
    this.key = key
    this.change({ tracker: tracker ?? emptyTracker(), busy: false })
    if (settings.mode === 'demo' && !this.state.tabLocked) {
      if (tracker?.active && Date.now() - tracker.active.observedAt > 3_000) {
        this.updateTracker(endUnobserved(tracker))
      }
      this.demo = createDemo(this.state.tracker.readings, !!this.state.tracker.active)
      this.received(this.demo.frame(Date.now()))
      this.startDemoTimer()
    }
    if (settings.mode === 'live') {
      this.updateTracker(interrupt(this.state.tracker))
      this.startLive()
    }
  }

  async saveSettings(settings: Settings, token: string | null, remember: boolean) {
    if (this.state.tabLocked || this.state.busy) return
    const before = this.state.settings
    if (token !== null) this.token = token
    const hasToken = !!this.token
    this.change({ hasToken, remembersToken: hasToken && remember })
    const saving = this.storage?.saveSettings(settings, hasToken && remember ? this.token : '').catch(this.storageFailure)
    if (before.mode !== settings.mode || before.vin !== settings.vin) {
      await this.select(settings)
    } else {
      this.change({ settings })
      if (settings.mode === 'live' && (token !== null ||
          (before.connectionRoute ?? 'direct') !== (settings.connectionRoute ?? 'direct'))) {
        this.pauseLive()
        this.startLive()
      }
    }
    await saving
  }

  async removeToken() {
    await this.saveSettings(this.state.settings, '', false)
  }

  async erase() {
    if (this.state.tabLocked || this.state.busy) return
    this.pauseLive()
    this.stopDemoTimer()
    this.demo = undefined
    this.token = ''
    this.key = ''
    this.trackerCache.clear()
    this.change({
      busy: true, settings: defaultSettings, tracker: emptyTracker(), trips: [], hasToken: false,
      remembersToken: false, transport: 'idle', vehicleState: undefined,
      speed: undefined, lastLiveReadingAt: undefined, lastSeenLiveAt: undefined, liveFields: {},
    })
    try {
      await this.storage?.clear()
    } catch {
      this.storageFailure()
    } finally {
      this.change({ busy: false })
    }
  }

  retryConnection() {
    if (!canRetryConnection(this.state)) return
    this.pauseLive()
    this.startLive()
  }

  checkVehicleSetup(signal: AbortSignal) {
    const { settings, tabLocked } = this.state
    const endpoint = endpointFor(settings.connectionRoute)
    if (tabLocked || !endpoint || !this.token || !settings.vin || settings.mode !== 'live') {
      throw new Error('Select a vehicle and load a Teslemetry token first.')
    }
    return inspectVehicle(settings.vin, this.token, signal, endpoint)
  }

  toggleDemo() {
    if (!this.demo || this.state.busy) return
    this.received(this.demo.setDriving(!this.state.tracker.active, Math.max(Date.now(), (this.state.tracker.lastAt ?? 0) + 1)))
  }

  reset() {
    if (this.state.tabLocked || this.state.busy) return
    this.updateTracker(resetTrip(this.state.tracker, Date.now(), this.pricing()))
  }
}

export function canRetryConnection(state: ViewState) {
  return state.settings.mode === 'live' && !!state.settings.vin && state.hasToken && state.online &&
    !!endpointFor(state.settings.connectionRoute) && !state.tabLocked && !state.busy &&
    ['idle', 'blocked', 'reconnecting', 'unavailable'].includes(state.transport)
}

export function hasFreshLiveReading(state: ViewState) {
  return state.transport === 'connected' && state.online && state.vehicleState !== 'asleep' &&
    state.vehicleState !== 'offline' && state.lastLiveReadingAt !== undefined &&
    state.now - state.lastLiveReadingAt <= TELEMETRY_STALE_MS
}
