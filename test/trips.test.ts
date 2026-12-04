import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SignalPatch, Tracker } from '../src/model.ts'
import { demoPricing } from '../src/model.ts'
import {
  emptyTracker, endUnobserved, hasEnergy, interrupt, packPower, recordSample,
  resetTrip, restoreContinuity, tripQuality,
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
  let state = sample(emptyTracker(), 0, { gear: 'P', used: 80, regen: 10, odometer: 220 })
  state = sample(state, 1, { gear: 'D', used: 100, regen: 12, odometer: 220 })
  return sample(state, 2, { used: 101, regen: 12.25, odometer: 222 })
}

test('counter trip starts in drive, ignores parked energy, subtracts regeneration and closes in Park', () => {
  let state = counterTrip()
  assert.equal(state.active?.method, 'counters')
  closeTo(state.active?.energy.cost, 0.1875)
  state = sample(state, 3, { gear: 'R', used: 101.1, regen: 12.45, odometer: 222.1 })
  closeTo(state.active?.energy.cost, 0.1625)
  state = sample(state, 4, { gear: 'N', used: 101.2, regen: 12.45, odometer: 222.2 })
  const id = state.active?.id
  state = sample(state, 5, { gear: 'P', used: 101.4, regen: 12.5, odometer: 223 })
  assert.equal(state.active, undefined)
  assert.equal(state.lastTrip?.id, id)
  assert.equal(state.lastTrip?.endedAt, origin + 5000)
  closeTo(state.lastTrip?.energy.used, 1.4)
  closeTo(state.lastTrip?.energy.regen, .5)
  closeTo(state.lastTrip?.distance, 3)
  assert.deepEqual(state.lastTrip?.quality, [])
  state = sample(state, 6, { used: 140, regen: 15, odometer: 223 })
  closeTo(state.lastTrip?.energy.used, 1.4)
})

test('late odometer updates may complete distance at Park without adding energy', () => {
  let state = sample(counterTrip(), 8, { gear: 'P', used: 101.1, regen: 12.25 })
  assert.ok(state.lastTrip?.quality.includes('distance boundary missed'))
  const id = state.lastTrip?.id
  state = sample(state, 10, { odometer: 222.3, used: 150 })
  assert.equal(state.lastTrip?.id, id)
  closeTo(state.lastTrip?.distance, 2.3)
  closeTo(state.lastTrip?.energy.used, 1.1)
  assert.ok(!state.lastTrip?.quality.includes('distance boundary missed'))
  state = sample(state, 41, { odometer: 223 })
  closeTo(state.lastTrip?.distance, 2.3)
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
  assert.ok(state.active && tripQuality(state.active).includes('counter reset'))
  state = sample(state, 4, { used: 3.25, regen: 1.05, odometer: 20.5 })
  closeTo(state.active?.energy.used, 1.25)
  closeTo(state.active?.energy.regen, .30)
  closeTo(state.active?.distance, 2.5)
})

test('manual reset records the old trip and clears every energy baseline for the new trip', () => {
  let state = resetTrip(counterTrip(), origin + 3000, pricing)
  closeTo(state.lastTrip?.energy.used, 1)
  assert.equal(state.active?.startedAt, origin + 3000)
  state = sample(state, 4, { used: 110, regen: 13, odometer: 223 })
  state = sample(state, 5, { used: 110.25, regen: 13.1, odometer: 224 })
  closeTo(state.active?.energy.used, .25)
  closeTo(state.active?.energy.regen, .1)
  closeTo(state.active?.distance, 1)
})

test('fallback pack-power integration uses source time and separates both sides of a sign change', () => {
  let state = sample(emptyTracker(), 0, { gear: 'P', voltage: 400, current: 100 })
  state = sample(state, 2, { gear: 'D', voltage: 400, current: 50 })
  state = sample(state, 6, { voltage: 400, current: -25 })
  assert.equal(state.active?.method, 'power')
  closeTo(state.active?.energy.used, 20 * (8 / 3) / 7200)
  closeTo(state.active?.energy.regen, 10 * (4 / 3) / 7200)
  closeTo(packPower(state.readings, origin + 6000)?.value, -10)
  assert.equal(packPower(state.readings, origin + 22_000), undefined)
})

test('power gaps from long intervals, bad voltages and missing data never add energy', () => {
  let state = sample(emptyTracker(), 1, { gear: 'D', voltage: 400, current: 100 })
  state = sample(state, 17, { voltage: 400, current: 100 })
  state = sample(state, 18, { voltage: null, current: 100 })
  assert.equal(state.active?.energy.used, 0)
  assert.equal(packPower(state.readings, origin + 18_000), undefined)
  state = sample(state, 19, { voltage: 400, current: 100 })
  state = sample(state, 21, { current: 100 })
  closeTo(state.active?.energy.used, 40 * 2 / 3600)
  assert.ok(state.active && tripQuality(state.active).includes('telemetry gap'))
  assert.ok(state.active && tripQuality(state.active).includes('joined late'))
})

test('power is usable when a counter is missing or invalid', () => {
  let state = sample(emptyTracker(), 1, { gear: 'D', used: 120, regen: null, voltage: 400, current: 100 })
  state = sample(state, 2, { used: 121, current: 100 })
  assert.equal(state.active?.method, 'power')
  closeTo(state.active?.energy.used, 40 / 3600)
})

test('restored trip bridges short gaps with matching stamped gear and cumulative readings', () => {
  let state = interrupt(structuredClone(counterTrip()))
  const original = state.active?.id
  state = restoreContinuity(state, { at: origin + 1000, value: 'D' }, origin + 90_000)
  assert.equal(state.active?.awaitingGear, false)
  state = sample(state, 91, { used: 103, regen: 12.5, odometer: 225 })
  assert.equal(state.active?.id, original)
  closeTo(state.active?.energy.used, 3)
  closeTo(state.active?.energy.regen, .5)
  closeTo(state.active?.distance, 5)
  assert.ok(state.active && tripQuality(state.active).includes('telemetry gap'))
})

test('unconfirmed interruptions and later Park never count energy on the other side', () => {
  let state = interrupt(counterTrip())
  const oldId = state.active?.id
  state = sample(state, 6, { used: 200 })
  assert.equal(state.active?.energy.used, 1)
  state = restoreContinuity(state, { at: origin + 5000, value: 'D' }, origin + 6000)
  assert.equal(state.active?.awaitingGear, true)
  state = sample(state, 7, { gear: 'D', used: 202, regen: 50 })
  assert.equal(state.lastTrip?.id, oldId)
  assert.equal(state.lastTrip?.endedAt, origin + 2000)
  assert.notEqual(state.active?.id, oldId)
  assert.equal(state.active?.energy.used, 0)

  state = interrupt(state)
  state = sample(state, 9, { gear: 'P', used: 500, regen: 200 })
  assert.equal(state.active, undefined)
  assert.equal(state.lastTrip?.energy.used, 0)
  assert.ok(state.lastTrip?.quality.includes('energy unavailable'))
})

test('sleep ends at the last observed time and late recovery never extrapolates', () => {
  let state = interrupt(counterTrip())
  state = restoreContinuity(state, { at: origin + 1000, value: 'D' }, origin + 200_000)
  assert.equal(state.active?.awaitingGear, true)
  state = endUnobserved(state)
  assert.equal(state.lastTrip?.endedAt, origin + 2000)
  assert.ok(state.lastTrip && hasEnergy(state.lastTrip))
  assert.ok(state.lastTrip?.quality.includes('telemetry gap'))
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
