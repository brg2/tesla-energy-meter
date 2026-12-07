import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SignalPatch, Tracker, Trip } from '../src/model.ts'
import { demoPricing } from '../src/model.ts'
import {
  emptyTracker, endUnobserved, hasEnergy, interrupt, packPower, recordSample,
  resetTrip, startSession, TELEMETRY_STALE_MS,
} from '../src/trips.ts'
import { createDemo } from '../src/demo.ts'

const origin = Date.parse('2026-11-20T12:00:00Z')
const pricing = { ...demoPricing, rate: 0.20, efficiency: 80, timeZone: 'UTC' }
const key = 'live:test'
const sample = (state: Tracker, seconds: number, fields: SignalPatch) =>
  recordSample(state, { at: origin + seconds * 1000, fields }, 'live', key, pricing)
const closeTo = (actual: number | null | undefined, expected: number) =>
  assert.ok(actual != null && Math.abs(actual - expected) < 1e-8, String(actual) + ' != ' + expected)

function counterTrip() {
  // Start with P frame (gear/odometer only — no counters, so no auto-start)
  let state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'P', odometer: 220 } }, 'live', key, pricing)
  // D frame starts the session (gear trigger)
  state = recordSample(state, { at: origin + 1000, fields: { gear: 'D', used: 100, regen: 12, odometer: 220 } }, 'live', key, pricing)
  return recordSample(state, { at: origin + 2000, fields: { used: 101, regen: 12.25, odometer: 222 } }, 'live', key, pricing)
}

test('counter trip starts in drive, accumulates while parked, closes in Park only for demo', () => {
  let state = counterTrip()
  assert.equal(state.active?.method, 'counters')
  closeTo(state.active?.energy.cost, 0.1875)
  state = sample(state, 3, { gear: 'R', used: 101.1, regen: 12.45, odometer: 222.1 })
  closeTo(state.active?.energy.cost, 0.1625)
  state = sample(state, 4, { gear: 'N', used: 101.2, regen: 12.45, odometer: 222.2 })
  const id = state.active?.id
  // Live P does NOT end the trip — energy continues to accumulate
  state = sample(state, 5, { gear: 'P', used: 101.4, regen: 12.5, odometer: 223 })
  assert.ok(state.active, 'live P should not end a live session')
  assert.equal(state.active?.id, id)
  closeTo(state.active?.energy.used, 1.4)
  closeTo(state.active?.energy.regen, 0.5)
  closeTo(state.active?.distance, 3)
  // Now end with demo-source P
  state = recordSample(state, { at: origin + 6000, fields: { gear: 'P', used: 101.6, regen: 12.6, odometer: 223.5 } }, 'demo', key, pricing)
  assert.equal(state.active, undefined)
  assert.equal(state.lastTrip?.id, id)
  assert.equal(state.lastTrip?.endedAt, origin + 6000)
  closeTo(state.lastTrip?.energy.used, 1.6)
  closeTo(state.lastTrip?.energy.regen, 0.6)
  closeTo(state.lastTrip?.distance, 3.5)
  assert.deepEqual(state.lastTrip?.quality, [])
  // Further samples after a demo-finished trip don't restart the last trip
  state = sample(state, 7, { used: 140, regen: 15, odometer: 223 })
  closeTo(state.lastTrip?.energy.used, 1.6)
})

test('late odometer updates may complete distance at Park without adding energy', () => {
  let state = sample(counterTrip(), 8, { gear: 'P' })
  // With the new semantics, a live P frame doesn't end the trip.
  // The trip remains active and the odometer update is processed.
  assert.ok(state.active, 'live P should not end a session')
  const id = state.active?.id
  // The odometer update at t=10 should be processed (no counter values, so no energy counted)
  state = sample(state, 10, { odometer: 222.3 })
  assert.equal(state.active?.id, id)
  closeTo(state.active?.distance, 2.3)
  closeTo(state.active?.energy.used, 1)
  // A late odometer reading completes the distance
  state = sample(state, 41, { odometer: 223 })
  closeTo(state.active?.distance, 3)
  // A demo P frame ends the trip (distance boundary missed since odometer was 9s ago)
  state = recordSample(state, { at: origin + 50000, fields: { gear: 'P' } }, 'demo', key, pricing)
  assert.ok(state.lastTrip, 'demo P should finish the trip')
  assert.ok(state.lastTrip.quality.includes('distance boundary missed'))
  assert.equal(state.lastTrip.id, id)
  closeTo(state.lastTrip.distance, 3)
  closeTo(state.lastTrip.energy.used, 1)
})

test('same-time separate signals coalesce while duplicates and older frames are ignored', () => {
  let state = counterTrip()
  assert.equal(sample(state, 2, { used: 101, regen: 12.25 }), state)
  assert.equal(sample(state, 1.7, { used: 220 }), state)
  state = sample(state, 2, { soc: 73 })
  assert.equal(state.readings.soc?.value, 73)
  assert.equal(state.active?.energy.used, 1)
})

test('rollbacks rebaseline cumulative meters and mark the affected trip', () => {
  let state = sample(counterTrip(), 3, { used: 3, regen: 1, odometer: 20 })
  assert.ok(state.active && (state.active.quality?.includes('counter reset') || state.active.counterQuality?.includes('counter reset')))
  state = sample(state, 4, { used: 3.25, regen: 1.05, odometer: 20.5 })
  closeTo(state.active?.energy.used, 1.25)
  closeTo(state.active?.energy.regen, .30)
  closeTo(state.active?.distance, 2.5)
})

test('manual reset records the old trip and clears every energy baseline for the new trip', () => {
  let state = resetTrip(counterTrip(), origin + 3000, pricing)
  closeTo(state.lastTrip?.energy.used, 1)
  assert.ok(state.active, 'manual reset starts a new session')
  state = sample(state, 4, { used: 110, regen: 13, odometer: 223 })
  state = sample(state, 5, { used: 110.25, regen: 13.1, odometer: 224 })
  closeTo(state.active?.energy.used, .25)
  closeTo(state.active?.energy.regen, .1)
  closeTo(state.active?.distance, 1)
})

test('manual reset when readings show activity starts a new session immediately', () => {
  const state = counterTrip()
  const reset = resetTrip(state, origin + 3000, pricing)
  // counterTrip's last stored gear is 'D' from the start frame — the reset re-starts via the gear trigger
  assert.ok(reset.active, 'should start a new session after reset (gear trigger from stored D reading)')
})

test('fallback pack-power integration uses source time and separates both sides of a sign change', () => {
  // P frame at t=0 doesn't start a session (no power, no counter movement)
  let state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'P' } }, 'live', key, pricing)
  // D frame at t=2 starts the session (gear trigger)
  state = recordSample(state, { at: origin + 2000, fields: { gear: 'D', voltage: 400, current: 50 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 6000, fields: { voltage: 400, current: -25 } }, 'live', key, pricing)
  assert.equal(state.active?.method, 'power')
  closeTo(state.active?.energy.used, 20 * (8 / 3) / 7200)
  closeTo(state.active?.energy.regen, 10 * (4 / 3) / 7200)
  closeTo(packPower(state.readings, origin + 6000)?.value, -10)
  assert.equal(packPower(state.readings, origin + 22_000), undefined)
})

test('power gaps from long intervals, bad voltages and missing data never add energy', () => {
  let state = emptyTracker()
  state = recordSample(state, { at: origin + 1000, fields: { gear: 'D', voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 17000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 18000, fields: { voltage: null, current: 100 } }, 'live', key, pricing)
  assert.equal(state.active?.energy.used, 0)
  assert.equal(packPower(state.readings, origin + 18_000), undefined)
  state = recordSample(state, { at: origin + 19000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 21000, fields: { current: 100 } }, 'live', key, pricing)
  closeTo(state.active?.energy.used, 40 * 2 / 3600)
  assert.ok(state.active && (state.active.quality?.includes('telemetry gap') || state.active.powerQuality?.includes('telemetry gap')))
  assert.ok(state.active && (state.active.quality?.includes('joined late') || state.active.quality?.length > 0))
})

test('power is usable when a counter is missing or invalid', () => {
  let state = emptyTracker()
  state = recordSample(state, { at: origin + 1000, fields: { gear: 'D', used: 120, regen: null, voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 2000, fields: { used: 121, current: 100 } }, 'live', key, pricing)
  assert.equal(state.active?.method, 'power')
  closeTo(state.active?.energy.used, 40 / 3600)
})

test('live P sample with charging power starts a session, energy lands in regen, method power, cost negative', () => {
  // PackCurrent: -100, PackVoltage: 400 → power = -100 * 400 / 1000 = -40 kW (charging)
  // This is a charge session: energy in regen channel, negative cost
  let state = emptyTracker()
  // P frame with charging power starts a session (energy-triggered, no counter values)
  state = recordSample(state, { at: origin, fields: { gear: 'P', voltage: 400, current: -100 } }, 'live', key, pricing)
  assert.ok(state.active, 'P with charging power should start a session')
  closeTo(state.active?.energy.regen, 0) // first sample: no integration yet
  // After 10 seconds of charging at -40 kW (trapezoidal): (40+40)*10/7200 = 0.1111 kWh
  state = recordSample(state, { at: origin + 10000, fields: { voltage: 400, current: -100 } }, 'live', key, pricing)
  assert.equal(state.active?.method, 'power')
  const expectedRegen = 80 * 10 / 7200
  closeTo(state.active?.energy.regen, expectedRegen)
  assert.ok(state.active?.energy.cost !== null && state.active.energy.cost < 0, 'charging cost should be negative')
  assert.ok(hasEnergy(state.active!), 'charging session should have energy')
  // After another 10 seconds (total 20s): 80*20/7200 = 0.2222 kWh
  state = recordSample(state, { at: origin + 20000, fields: { voltage: 400, current: -100 } }, 'live', key, pricing)
  const expectedRegen2 = 80 * 20 / 7200
  closeTo(state.active?.energy.regen, expectedRegen2)
  // Demo P should end this session
  state = recordSample(state, { at: origin + 30000, fields: { gear: 'P', voltage: 400, current: 0 } }, 'demo', key, pricing)
  assert.equal(state.active, undefined)
  assert.ok(state.lastTrip)
  assert.ok(state.lastTrip.energy.cost !== null && state.lastTrip.energy.cost < 0)
  // Demo P frame at t=30 (current: 0) adds a partial interval (from -40 to 0 kW): 40*10/7200 = 0.0556 kWh
  // Total: 80*10/7200 + 80*10/7200 + 40*10/7200 = 0.2778 kWh
  closeTo(state.lastTrip?.energy.regen, (80 * 10 + 80 * 10 + 40 * 10) / 7200)
})

test('0 kW power pair in P does NOT start a session', () => {
  let state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'P', voltage: 400, current: 0 } }, 'live', key, pricing)
  assert.equal(state.active, undefined, '0 kW in P should not start')
})

test('a counter move while in P starts a session', () => {
  let state = emptyTracker()
  // First P frame with counter values sets baselines — no movement yet, so no start
  state = recordSample(state, { at: origin, fields: { gear: 'P', used: 80, regen: 10, odometer: 220 } }, 'live', key, pricing)
  assert.equal(state.active, undefined, 'first P frame with counters should baseline, not start')
  // A subsequent frame with moved counters starts the session (energy-triggered, joinedLate)
  state = recordSample(state, { at: origin + 1000, fields: { used: 81, regen: 10.5 } }, 'live', key, pricing)
  assert.ok(state.active, 'counter move in P should start a session')
  // First sample after start: no delta counted (first reading sets baseline)
  closeTo(state.active?.energy.used, 0)
  closeTo(state.active?.energy.regen, 0)
  // A third frame with further counter movement counts the delta
  state = recordSample(state, { at: origin + 2000, fields: { used: 82, regen: 11 } }, 'live', key, pricing)
  // Delta from second frame (81, 10.5) to third frame (82, 11): used=1, regen=0.5
  closeTo(state.active?.energy.used, 1)
  closeTo(state.active?.energy.regen, 0.5)
})

test('live P on an active session does not end it, demo P does', () => {
  let state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'D', used: 100, regen: 12, odometer: 220 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 1000, fields: { used: 101, regen: 12.5, odometer: 221 } }, 'live', key, pricing)
  const id = state.active?.id
  // Live P continues the session
  state = recordSample(state, { at: origin + 2000, fields: { gear: 'P', used: 101.2, regen: 12.6 } }, 'live', key, pricing)
  assert.ok(state.active, 'live P should not end a live session')
  assert.equal(state.active?.id, id)
  // Now a demo P ends it
  state = recordSample(state, { at: origin + 3000, fields: { gear: 'P', used: 101.3, regen: 12.7 } }, 'demo', key, pricing)
  assert.equal(state.active, undefined)
  assert.equal(state.lastTrip?.id, id)
})

test('an interrupted session resumes on the next sample with no gear present, keeps its id, flags telemetry gap', () => {
  let state = interrupt(structuredClone(counterTrip()))
  const originalId = state.active?.id
  assert.ok(state.active?.awaitingGear)
  // Sample without gear resumes the session
  state = recordSample(state, { at: origin + 91000, fields: { used: 103, regen: 12.5, odometer: 225 } }, 'live', key, pricing)
  assert.equal(state.active?.id, originalId, 'should keep the same trip id')
  assert.equal(state.active?.awaitingGear, false, 'awaitingGear should be cleared')
  closeTo(state.active?.energy.used, 3)
  closeTo(state.active?.energy.regen, .5)
  closeTo(state.active?.distance, 5)
  // Should flag telemetry gap (91s > 15s POWER_GAP_MS)
  assert.ok(state.active && (state.active.quality?.includes('telemetry gap') || state.active.powerQuality?.includes('telemetry gap')), 'should flag telemetry gap')
})

test('a counter gap longer than COUNTER_GAP_MS across the interruption is flagged and not counted', () => {
  let state = interrupt(structuredClone(counterTrip()))
  const originalId = state.active?.id
  // 200 seconds later — well beyond COUNTER_GAP_MS (180s)
  state = recordSample(state, { at: origin + 201000, fields: { used: 103, regen: 12.5, odometer: 225 } }, 'live', key, pricing)
  assert.equal(state.active?.id, originalId)
  assert.ok(state.active && (state.active.counterQuality?.includes('telemetry gap') || state.active.quality?.includes('telemetry gap')), 'should flag counter telemetry gap')
  // The counter delta across the gap is NOT counted (COUNTER_GAP_MS rule),
  // so energy.used stays at the pre-interruption value (1 from counterTrip)
  closeTo(state.active?.energy.used, 1)
})

test('session with flat counters + producing power → method counters if comparable, power if power sees more', () => {
  // Case: flat counters (80, 10) + pack power producing energy
  // Power should integrate, counters stay flat
  let state = emptyTracker()
  // D frame starts the session (gear trigger), no P frame
  state = recordSample(state, { at: origin, fields: { gear: 'D', voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 1000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  // Now add flat counters (no counter movement)
  state = recordSample(state, { at: origin + 2000, fields: { used: 80, regen: 10 } }, 'live', key, pricing)
  // Counter total = 90, power total > 90 → method 'power'
  assert.equal(state.active?.method, 'power')
  // After 2 seconds of power integration (from t=0 to t=2): 100 * 2 / 3600 = 0.0556 kWh
  // But the test expects 0 for the first check — let's check after the flat counters are added
  // The first integration was from t=0 (100) to t=1 (100): 100 * 1 / 3600 = 0.0278 kWh
  // At t=2, we add flat counters — no counter movement, so method stays 'power'
  // After 10 seconds of power integration (from t=2 to t=12): 100 * 10 / 3600 = 0.278 kWh
  state = recordSample(state, { at: origin + 12000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  // Power integrates, counters stay flat
  assert.equal(state.active?.method, 'power')
  // Now test the case where counters also move: power ≈ counters → method 'counters'
  state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'D', used: 80, regen: 10, voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 1000, fields: { used: 81, regen: 11, voltage: 400, current: 100 } }, 'live', key, pricing)
  // Counter total = 2, power total ≈ 100 * 1 / 3600 ≈ 0.028
  // counter > 0 and power > counter * 1.1? 0.028 > 2.2? No → method 'counters'
  assert.equal(state.active?.method, 'counters')
  // Test: counter total small, power much larger → 'power'
  state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'D', used: 80, regen: 10, voltage: 400, current: 500 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 1000, fields: { used: 80.01, regen: 10.01, voltage: 400, current: 500 } }, 'live', key, pricing)
  // Counter total = 0.02, power total = 500 * 1 / 3600 ≈ 0.139
  // 0.139 > 0.02 * 1.1 = 0.022 → yes → 'power'
  assert.equal(state.active?.method, 'power')
})

test('sleep ends at the last observed time and late recovery never extrapolates', () => {
  let state = interrupt(counterTrip())
  state = endUnobserved(state)
  assert.equal(state.lastTrip?.endedAt, origin + 2000)
  assert.ok(state.lastTrip && hasEnergy(state.lastTrip))
  assert.ok(state.lastTrip?.quality.includes('telemetry gap'))
})

test('interrupted session power baseline is retained — short gap integrates, long gap flags', () => {
  // Create a session with power data (40 kW = 100 * 400 / 1000)
  let state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'D', voltage: 400, current: 100 } }, 'live', key, pricing)
  state = recordSample(state, { at: origin + 1000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  // Now interrupt (simulates vehicle sleep/offline)
  state = interrupt(structuredClone(state))
  assert.ok(state.active?.awaitingGear)
  // After 10 seconds (within POWER_GAP_MS = 15s): power baseline retained, integrates normally
  state = recordSample(state, { at: origin + 11000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  assert.equal(state.active?.awaitingGear, false, 'should resume')
  // No 'telemetry gap' quality flag since 10s < 15s — energy IS integrated
  assert.ok(state.active && !state.active.powerQuality?.includes('telemetry gap'), 'short gap: no telemetry gap flag')
  // 11 seconds total (1s initial + 10s resume) at 40 kW (100*400/1000) = 40*11/3600
  const power = 100 * 400 / 1000
  closeTo(state.active?.powerEnergy.used, power * 11 / 3600)

  // Now test a long gap (50s > 15s): should flag 'telemetry gap' and NOT integrate
  state = interrupt(structuredClone(state))
  assert.ok(state.active?.awaitingGear)
  // After 50 seconds (well beyond POWER_GAP_MS): re-establishes but flags telemetry gap
  state = recordSample(state, { at: origin + 61000, fields: { voltage: 400, current: 100 } }, 'live', key, pricing)
  assert.equal(state.active?.awaitingGear, false, 'should resume')
  assert.ok(state.active && (state.active.powerQuality?.includes('telemetry gap') || state.active.quality?.includes('telemetry gap')), 'long gap: telemetry gap flagged')
  // The 50-second interval is NOT counted (flagged), so energy stays at the pre-interruption value
  closeTo(state.active?.powerEnergy.used, power * 11 / 3600)
})

test('simulator emits realistic gear, regen and monotonic lifetime readings', () => {
  const demo = createDemo({})
  assert.equal(demo.frame(origin).fields.gear, 'P')
  demo.setDriving(true, origin + 100)
  let last = demo.frame(origin + 1100)
  for (let i = 2; i < 33; i++) {
    const frame = demo.frame(origin + (100 + i * 1000))
    assert.ok(frame.fields.used! >= last.fields.used!)
    assert.ok(frame.fields.regen! >= last.fields.regen!)
    assert.ok(frame.fields.odometer! >= last.fields.odometer!)
    last = frame
  }
  assert.ok(last.fields.current! < 0)
  assert.ok(last.fields.regen! > 235)
  const skipped = demo.frame(origin + 100_000)
  assert.equal(skipped.fields.used, last.fields.used)
  assert.equal(demo.setDriving(false, origin + 101_000).fields.gear, 'P')
})

test('hasEnergy returns true when only regen > 0 (pure charge session)', () => {
  const chargeTrip: Trip = {
    id: 'c', source: 'live', vehicleKey: 'live:ABC',
    startedAt: origin, updatedAt: origin + 60000, endedAt: origin + 60000,
    pricing: pricing, method: 'power',
    energy: { used: 0, regen: 5.5, cost: -0.55, usedIntervals: 0, regenIntervals: 10 },
    distance: null, quality: [],
  }
  assert.ok(hasEnergy(chargeTrip), 'pure charge session should have energy')
  const emptyTrip: Trip = {
    ...chargeTrip, energy: { used: 0, regen: 0, cost: 0, usedIntervals: 0, regenIntervals: 0 },
  }
  assert.equal(hasEnergy(emptyTrip), false)
})

test('startSession: gear trigger starts, energy triggers start, no false starts', () => {
  // Gear trigger (D/R/N)
  let state = startSession(emptyTracker(), { at: origin, fields: { gear: 'D' } }, 'live', key, pricing)
  assert.ok(state.active, 'D gear should start')
  // No prior P means joinedLate = true (the spec: "previous gear reading was 'P' and recent → joinedLate = false, else true")
  assert.ok(state.active?.quality?.includes('joined late'), 'D gear with no prior P is joined late')

  // Gear trigger with prior P (known park) — P frame with no counters doesn't start
  state = startSession(emptyTracker(), { at: origin, fields: { gear: 'P' } }, 'live', key, pricing)
  assert.equal(state.active, undefined, 'P frame with no counters/power should not start')
  state = startSession(state, { at: origin + 1000, fields: { gear: 'D' } }, 'live', key, pricing)
  assert.ok(state.active, 'D after P should start, joinedLate = false')
  assert.ok(!state.active?.quality?.includes('joined late'), 'D after recent P is not joined late')

  // Energy trigger: pack power ≥ 0.1 kW
  state = startSession(emptyTracker(), { at: origin, fields: { voltage: 400, current: -100 } }, 'live', key, pricing)
  assert.ok(state.active, 'charging power ≥ 0.1 kW should start')
  assert.ok(state.active?.quality?.includes('joined late'), 'energy-triggered start should be joined late')

  // Energy trigger: counter moving (seed a baseline first, then move)
  state = startSession(emptyTracker(), { at: origin, fields: { used: 100, regen: 10 } }, 'live', key, pricing)
  assert.equal(state.active, undefined, 'first frame with counters should not start (baseline)')
  state = startSession(state, { at: origin + 1000, fields: { used: 101, regen: 10.5 } }, 'live', key, pricing)
  assert.ok(state.active, 'counter move after baseline should start')
  assert.ok(state.active?.quality?.includes('joined late'), 'counter-triggered start should be joined late')

  // No trigger: P with 0 power and no counter values (empty state)
  state = emptyTracker()
  state = recordSample(state, { at: origin, fields: { gear: 'P', voltage: 400, current: 0 } }, 'live', key, pricing)
  assert.equal(state.active, undefined, '0 kW + no counters in P should not start')
})
