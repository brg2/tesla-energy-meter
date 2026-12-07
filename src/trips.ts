import type { ActiveTrip, Energy, Gear, Meter, Pricing, Quality, Readings, Sample, Source, Tracker, Trip } from './model.ts'
import { estimatedCost } from './pricing.ts'

export const POWER_GAP_MS = 15_000
export const SESSION_START_POWER_KW = 0.1
const VOLTAGE_AGE_MS = 10_000
export const TELEMETRY_STALE_MS = 75_000
const COUNTER_GAP_MS = 180_000

export function emptyTracker(): Tracker {
  return { readings: {} }
}

function emptyEnergy(pricing: Pricing): Energy {
  return { used: 0, regen: 0, cost: pricing.rate === null ? null : 0, usedIntervals: 0, regenIntervals: 0 }
}

function flag(quality: Quality[], reason: Quality) {
  if (!quality.includes(reason)) quality.push(reason)
}

function startTrip(at: number, source: Source, key: string, pricing: Pricing, joinedLate: boolean): ActiveTrip {
  const powerEnergy = emptyEnergy(pricing)
  return {
    id: crypto.randomUUID(), source, vehicleKey: key, startedAt: at, updatedAt: at, observedAt: at,
    pricing: structuredClone(pricing), method: 'power', energy: powerEnergy, distance: null,
    quality: joinedLate ? ['joined late'] : [], meters: {}, powerQuality: [], counterQuality: [],
    powerEnergy, counterEnergy: emptyEnergy(pricing), awaitingGear: false,
  }
}

function addEnergy(trip: ActiveTrip, energy: Energy, channel: 'used' | 'regen', kwh: number, from: number, to: number) {
  energy[channel] += kwh
  if (channel === 'used') {
    energy.usedIntervals++
    energy.lastUsedAt = to
  } else {
    energy.regenIntervals++
    energy.lastRegenAt = to
  }
  const cost = estimatedCost(channel === 'used' ? kwh : -kwh, from, to, trip.pricing)
  if (energy.cost !== null && cost !== null) energy.cost += cost
}

export function packPower(readings: Readings, now: number): Meter | undefined {
  const { current, voltage } = readings
  if (!current || current.value === null || !voltage || voltage.value === null ||
      voltage.value <= 0 || now - current.at > POWER_GAP_MS ||
      Math.abs(voltage.at - current.at) > VOLTAGE_AGE_MS) return
  const value = current.value * voltage.value / 1000
  if (Number.isFinite(value)) return { value, at: current.at }
}

// Divide the trapezoid at zero so discharge and regeneration stay separate.
function integrate(trip: ActiveTrip, from: Meter, to: Meter) {
  const energy = trip.powerEnergy
  if (from.value * to.value < 0) {
    const zeroAt = from.at + (to.at - from.at) * Math.abs(from.value) / (Math.abs(from.value) + Math.abs(to.value))
    addEnergy(trip, energy, from.value > 0 ? 'used' : 'regen', Math.abs(from.value) * (zeroAt - from.at) / 7_200_000, from.at, zeroAt)
    addEnergy(trip, energy, to.value > 0 ? 'used' : 'regen', Math.abs(to.value) * (to.at - zeroAt) / 7_200_000, zeroAt, to.at)
    return
  }
  const delta = (from.value + to.value) * (to.at - from.at) / 7_200_000
  addEnergy(trip, energy, 'used', Math.max(0, delta), from.at, to.at)
  addEnergy(trip, energy, 'regen', Math.max(0, -delta), from.at, to.at)
}

function observeNumber(trip: ActiveTrip, channel: 'odometer' | 'used' | 'regen', at: number, value: number | null) {
  const previous = trip.meters[channel]
  const distance = channel === 'odometer'
  const quality = distance ? trip.quality : trip.counterQuality
  const boundary = distance ? 'distance boundary missed' : 'energy boundary missed'
  if (value === null) {
    if (previous) flag(quality, boundary)
    delete trip.meters[channel]
    return
  }

  if (previous && at <= previous.at) return
  trip.meters[channel] = { value, at }
  if (!previous) {
    if (at - trip.startedAt > (distance ? 3_000 : 2_000)) flag(quality, boundary)
    return
  }
  if (value < previous.value) {
    flag(quality, 'counter reset')
    return
  }
  if (at - previous.at > COUNTER_GAP_MS) {
    flag(quality, 'telemetry gap')
    return
  }
  const delta = value - previous.value
  if (channel === 'odometer') trip.distance = (trip.distance ?? 0) + delta
  else addEnergy(trip, trip.counterEnergy, channel, delta, previous.at, at)
}

function observePower(trip: ActiveTrip, readings: Readings, at: number) {
  const current = packPower(readings, at)
  const previous = trip.meters.power
  if (current?.at !== at) {
    if (previous) flag(trip.powerQuality, 'telemetry gap')
    delete trip.meters.power
    return
  }
  if (previous && previous.at >= at) return
  trip.meters.power = current
  if (!previous) {
    if (at - trip.startedAt > 2_000) {
      // A late join (no power ever integrated) missed the start boundary. A mid-session
      // re-baseline after a bad sample is a gap, not a missed boundary.
      const noPowerYet = trip.powerEnergy.usedIntervals + trip.powerEnergy.regenIntervals === 0
      flag(trip.powerQuality, noPowerYet ? 'energy boundary missed' : 'telemetry gap')
    }
    return
  }
  if (at - previous.at > POWER_GAP_MS) {
    flag(trip.powerQuality, 'telemetry gap')
    return
  }
  integrate(trip, previous, current)
}

function activeEnergy(trip: ActiveTrip) {
  const { used, regen } = trip.meters
  const pair = !!(used && regen)
  const counter = pair ? trip.counterEnergy.used + trip.counterEnergy.regen : 0
  const power = trip.powerEnergy.used + trip.powerEnergy.regen
  if (pair && counter > 0 && power > counter * 1.1) trip.method = 'power'
  else if (pair && counter > 0) trip.method = 'counters'
  else if (power > 0) trip.method = 'power'
  // else keep current method (quiet session)
  trip.energy = trip.method === 'counters' ? trip.counterEnergy : trip.powerEnergy
}

export function hasEnergy(trip: Trip) {
  return trip.energy.used + trip.energy.regen > 0
}

export function tripQuality(trip: Trip) {
  const active = trip as Partial<ActiveTrip>
  return [...new Set([
    ...trip.quality,
    ...(trip.method === 'counters' ? active.counterQuality ?? [] : active.powerQuality ?? []),
  ])]
}

function finish(tracker: Tracker, at: number, unknownBoundary = false, parked = false) {
  const active = tracker.active
  if (!active) return
  const quality = tripQuality(active)
  const parkOdometer = active.meters.odometer
  if (parked && parkOdometer) {
    tracker.parkOdometer = { meter: parkOdometer, hadDistanceGap: quality.includes('distance boundary missed') }
  } else {
    delete tracker.parkOdometer
  }
  if (unknownBoundary) flag(quality, 'telemetry gap')
  if (!hasEnergy(active)) flag(quality, 'energy unavailable')
  if (active.distance === null) flag(quality, 'distance unavailable')
  // A park/reset event supplies the boundary. Older readings can leave an unobserved tail.
  if (hasEnergy(active) &&
      at - Math.min(active.energy.lastUsedAt ?? 0, active.energy.lastRegenAt ?? 0) > 2_000) {
    flag(quality, 'energy boundary missed')
  }
  if (active.distance !== null && at - (active.meters.odometer?.at ?? 0) > 3_000) {
    flag(quality, 'distance boundary missed')
  }
  const { id, source, vehicleKey, startedAt, updatedAt, pricing, method, energy, distance } = active
  tracker.lastTrip = { id, source, vehicleKey, startedAt, updatedAt, endedAt: Math.max(startedAt, at), pricing, method, energy, distance, quality }
  delete tracker.active
}

export function interrupt(state: Tracker): Tracker {
  const tracker = structuredClone(state)
  delete tracker.readings.gear
  delete tracker.readings.current
  delete tracker.readings.voltage
  delete tracker.parkOdometer
  if (tracker.active) {
    tracker.active.awaitingGear = true
  }
  return tracker
}

export function endUnobserved(state: Tracker) {
  const tracker = interrupt(state)
  if (tracker.active) finish(tracker, tracker.active.observedAt, true)
  return tracker
}

export function resetTrip(state: Tracker, at: number, pricing: Pricing) {
  const tracker = structuredClone(state)
  const active = tracker.active
  if (!active) {
    delete tracker.lastTrip
    delete tracker.parkOdometer
    return tracker
  }
  const connected = !active.awaitingGear
  finish(tracker, connected ? Math.max(at, active.observedAt) : active.observedAt, !connected)
  // Immediately start a new session when current readings show activity
  if (connected) {
    const lastGear = tracker.readings.gear?.value
    const power = packPower(tracker.readings, at)
    const hasPower = power && Math.abs(power.value) >= SESSION_START_POWER_KW
    if (lastGear && lastGear !== 'P') {
      tracker.active = startTrip(Math.max(at, active.observedAt), active.source, active.vehicleKey, pricing, false)
    } else if (hasPower) {
      tracker.active = startTrip(Math.max(at, active.observedAt), active.source, active.vehicleKey, pricing, false)
    }
  }
  tracker.lastAt = Math.max(tracker.lastAt ?? 0, at)
  return tracker
}

function updateParkOdometer(tracker: Tracker, at: number, value: number | null | undefined) {
  const boundary = tracker.parkOdometer
  const trip = tracker.lastTrip
  if (!boundary || !trip?.endedAt) return
  if (at - trip.endedAt > 30_000 || tracker.readings.gear?.value !== 'P') {
    delete tracker.parkOdometer
    return
  }
  if (value == null || value <= boundary.meter.value || at <= boundary.meter.at) return
  trip.distance = (trip.distance ?? 0) + value - boundary.meter.value
  boundary.meter = { at, value }
  trip.quality = trip.quality.filter(reason => reason !== 'distance unavailable' &&
    (reason !== 'distance boundary missed' || boundary.hadDistanceGap))
}

// Private helper: determine whether a sample should start a session (no active trip).
// Called from recordSample when there is no active trip.
// Returns a Tracker with an active trip if the sample triggers one, otherwise a Tracker without one.
function tryStartTrip(state: Tracker, fields: Sample['fields'], previousGear: Gear | null | undefined, at: number, source: Source, key: string, pricing: Pricing): Tracker {
  const keys = (Object.keys(fields) as (keyof Sample['fields'])[])
    .filter(name => fields[name] !== undefined && at > (state.readings[name]?.at ?? -1))
  if (!keys.length) return state

  const tracker = structuredClone(state)
  tracker.lastAt = at
  for (const name of keys) {
    Object.assign(tracker.readings, { [name]: { at, value: fields[name] } })
  }

  // 1. Gear trigger (D/R/N) — keep existing 'joined late' logic
  if (fields.gear && fields.gear !== 'P') {
    delete tracker.parkOdometer
    const knownPark = previousGear === 'P' && !!state.lastAt &&
      at - state.lastAt <= TELEMETRY_STALE_MS
    tracker.active = startTrip(at, source, key, pricing, !knownPark)
    return tracker
  }

  // 2. Energy-triggered start (when gear trigger did not fire)
  const power = packPower(tracker.readings, at)
  const hasPowerStart = power && Math.abs(power.value) >= SESSION_START_POWER_KW
  // Counter movement: both a prior reading AND a strictly greater current value
  const prevUsed = state.readings.used?.value
  const prevRegen = state.readings.regen?.value
  const counterMoving = (fields.used !== undefined && fields.used !== null && prevUsed !== undefined && prevUsed !== null && fields.used > prevUsed) ||
    (fields.regen !== undefined && fields.regen !== null && prevRegen !== undefined && prevRegen !== null && fields.regen > prevRegen)

  if (hasPowerStart || counterMoving) {
    delete tracker.parkOdometer
    tracker.active = startTrip(at, source, key, pricing, true) // joinedLate = true for energy-triggered starts
  }
  return tracker
}

export function recordSample(state: Tracker, sample: Sample, source: Source, key: string, pricing: Pricing): Tracker {
  const { at } = sample
  if (!Number.isFinite(at) || at < (state.lastAt ?? 0)) return state
  const keys = (Object.keys(sample.fields) as (keyof Sample['fields'])[])
    .filter(name => sample.fields[name] !== undefined && at > (state.readings[name]?.at ?? -1))
  if (!keys.length) return state

  const previousGear = state.readings.gear?.value
  const stale = !!state.lastAt && at - state.lastAt > TELEMETRY_STALE_MS
  const tracker = (stale && !!state.active) ? interrupt(state) : structuredClone(state)
  tracker.lastAt = at
  const fields: Sample['fields'] = {}
  for (const name of keys) {
    Object.assign(fields, { [name]: sample.fields[name] })
    Object.assign(tracker.readings, { [name]: { at, value: sample.fields[name] } })
  }

  let trip = tracker.active
  // Handle interrupted sessions: resume on any sample with new fields
  if (trip && trip.awaitingGear) {
    // Resume: set awaitingGear = false, flag 'telemetry gap' if at - trip.observedAt > POWER_GAP_MS
    trip.awaitingGear = false
    if (at - trip.observedAt > POWER_GAP_MS) {
      flag(trip.powerQuality, 'telemetry gap')
    }
    // Don't return — continue processing this sample below
  }

  // If no trip, attempt to start one from this sample
  if (!trip) {
    const started = tryStartTrip(state, fields, previousGear, at, source, key, pricing)
    if (started.active) {
      trip = started.active
      tracker.active = started.active
    } else {
      updateParkOdometer(tracker, at, fields.odometer)
      return tracker
    }
  }
  // Continue processing the trip below
  if (at < trip.startedAt) return tracker
  trip.observedAt = at
  trip.updatedAt = at

  for (const channel of ['odometer', 'used', 'regen'] as const) {
    if (fields[channel] !== undefined) observeNumber(trip, channel, at, fields[channel])
  }
  if (fields.current !== undefined) observePower(trip, tracker.readings, at)
  activeEnergy(trip)

  // A gear P sample finishes the trip ONLY when source === 'demo'
  if (source === 'demo' && fields.gear === 'P') {
    finish(tracker, at, false, true)
  }
  return tracker
}

// Start a trip when there is no active trip and the sample has new fields.
// Evaluate gear trigger first (D/R/N), then energy-triggered starts (pack power ≥ 0.1 kW, or counter moving).
// This is used by tests and can be called independently of recordSample.
export function startSession(state: Tracker, sample: Sample, source: Source, key: string, pricing: Pricing): Tracker {
  const { at } = sample
  if (!Number.isFinite(at) || at < (state.lastAt ?? 0)) return state
  const keys = (Object.keys(sample.fields) as (keyof Sample['fields'])[])
    .filter(name => sample.fields[name] !== undefined && at > (state.readings[name]?.at ?? -1))
  if (!keys.length) return state

  const previousGear = state.readings.gear?.value
  const tracker = structuredClone(state)
  tracker.lastAt = at
  const fields: Sample['fields'] = {}
  for (const name of keys) {
    Object.assign(fields, { [name]: sample.fields[name] })
    Object.assign(tracker.readings, { [name]: { at, value: sample.fields[name] } })
  }

  return tryStartTrip(state, fields, previousGear, at, source, key, pricing)
}
