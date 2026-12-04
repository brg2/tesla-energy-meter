import type { ActiveTrip, Energy, Gear, Meter, Pricing, Quality, Readings, Sample, Source, Tracker, Trip } from './model.ts'
import { estimatedCost } from './pricing.ts'

export const POWER_GAP_MS = 15_000
const VOLTAGE_AGE_MS = 10_000
export const TELEMETRY_STALE_MS = 75_000
const COUNTER_GAP_MS = 180_000
const RECOVERY_GAP_MS = 120_000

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
    if (at - trip.startedAt > 2_000) flag(trip.powerQuality, 'energy boundary missed')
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
  const initialPair = used && regen && Math.max(used.at, regen.at) - trip.startedAt <= 5_000
  const counterCoverage = trip.counterEnergy.usedIntervals && trip.counterEnergy.regenIntervals
  if (used && regen && (initialPair || (!trip.powerEnergy.usedIntervals && !trip.powerEnergy.regenIntervals))) {
    trip.method = 'counters'
  }
  if (trip.method === 'counters' && !counterCoverage && trip.powerEnergy.usedIntervals &&
      (!used || !regen || trip.updatedAt - trip.startedAt > TELEMETRY_STALE_MS)) {
    trip.method = 'power'
  }
  trip.energy = trip.method === 'counters' ? trip.counterEnergy : trip.powerEnergy
}

export function hasEnergy(trip: Trip) {
  return trip.energy.usedIntervals > 0 && trip.energy.regenIntervals > 0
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
    delete tracker.active.recoveryDeadline
    delete tracker.active.meters.power
  }
  return tracker
}

export function restoreContinuity(state: Tracker, gear: { at: number; value: Gear }, now: number): Tracker {
  const trip = state.active
  if (!trip?.awaitingGear || !trip.gearEvidence || gear.value === 'P' ||
      now - trip.observedAt > RECOVERY_GAP_MS || gear.at !== trip.gearEvidence.at ||
      gear.value !== trip.gearEvidence.value) return state
  const tracker = structuredClone(state)
  if (tracker.active) {
    tracker.readings.gear = gear
    tracker.active.awaitingGear = false
    tracker.active.recoveryDeadline = trip.observedAt + RECOVERY_GAP_MS
    flag(tracker.active.quality, 'telemetry gap')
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
  if (connected && tracker.readings.gear?.value && tracker.readings.gear.value !== 'P') {
    tracker.active = startTrip(Math.max(at, active.observedAt), active.source, active.vehicleKey, pricing, false)
    tracker.active.gearEvidence = { at: tracker.readings.gear.at, value: tracker.readings.gear.value }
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

export function recordSample(state: Tracker, sample: Sample, source: Source, key: string, pricing: Pricing): Tracker {
  const { at } = sample
  if (!Number.isFinite(at) || at < (state.lastAt ?? 0)) return state
  const keys = (Object.keys(sample.fields) as (keyof Sample['fields'])[])
    .filter(name => sample.fields[name] !== undefined && at > (state.readings[name]?.at ?? -1))
  if (!keys.length) return state

  const previousGear = state.readings.gear?.value
  const protectedBySnapshot = at <= (state.active?.recoveryDeadline ?? 0)
  const stale = !!state.lastAt && at - state.lastAt > TELEMETRY_STALE_MS
  const expiredRecovery = !!state.active?.recoveryDeadline && !protectedBySnapshot
  const tracker = (stale && !protectedBySnapshot) || expiredRecovery ? interrupt(state) : structuredClone(state)
  tracker.lastAt = at
  const fields: Sample['fields'] = {}
  for (const name of keys) {
    Object.assign(fields, { [name]: sample.fields[name] })
    Object.assign(tracker.readings, { [name]: { at, value: sample.fields[name] } })
  }

  let trip = tracker.active
  if (trip && (trip.awaitingGear || fields.gear === null)) {
    trip.awaitingGear = true
    if (fields.gear === 'P') {
      finish(tracker, trip.observedAt, true)
      return tracker
    }
    if (!fields.gear) return tracker
    finish(tracker, trip.observedAt, true)
    trip = undefined
  }

  if (!trip && fields.gear && fields.gear !== 'P') {
    delete tracker.parkOdometer
    const knownPark = previousGear === 'P' && !!state.lastAt &&
      at - state.lastAt <= TELEMETRY_STALE_MS
    trip = tracker.active = startTrip(at, source, key, pricing, !knownPark)
  }
  if (!trip) {
    updateParkOdometer(tracker, at, fields.odometer)
    return tracker
  }
  if (at < trip.startedAt) return tracker
  if (fields.gear && fields.gear !== 'P') trip.gearEvidence = { at, value: fields.gear }
  trip.observedAt = at
  trip.updatedAt = at
  delete trip.recoveryDeadline

  for (const channel of ['odometer', 'used', 'regen'] as const) {
    if (fields[channel] !== undefined) observeNumber(trip, channel, at, fields[channel])
  }
  if (fields.current !== undefined) observePower(trip, tracker.readings, at)
  activeEnergy(trip)
  if (fields.gear === 'P') finish(tracker, at, false, true)
  return tracker
}
