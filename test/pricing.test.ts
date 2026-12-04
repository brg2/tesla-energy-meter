import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultSettings } from '../src/model.ts'
import type { Trip } from '../src/model.ts'
import { estimatedCost, gasolineCost, validateSettings } from '../src/pricing.ts'
import { periodTotals, toCsv } from '../src/history.ts'

const pricing = { ...defaultSettings, rate: .2, timeZone: 'UTC', efficiency: 80 }
const at = (time: string) => Date.parse('2026-12-01T' + time + 'Z')

test('wall energy includes charging losses and regeneration reverses its marginal cost', () => {
  assert.equal(estimatedCost(4, at('18:00:00'), at('18:02:00'), pricing), 1)
  assert.equal(estimatedCost(-4, at('18:00:00'), at('18:02:00'), pricing), -1)
  assert.equal(estimatedCost(4, 0, 0, { ...pricing, rate: null }), null)
  assert.equal(estimatedCost(4, 0, 0, { ...pricing, rate: 0 }), 0)
})

test('TOU cost splits at tariff boundaries and supports a window across midnight', () => {
  const rates = { ...pricing, timeRates: [{ start: '22:00', end: '07:00', price: .4 }] }
  assert.equal(estimatedCost(4, at('21:59:30'), at('22:00:30'), rates), 1.5)
  assert.equal(estimatedCost(4, at('00:01:00'), at('00:02:00'), rates), 2)
  assert.equal(estimatedCost(4, at('07:00:00'), at('07:01:00'), rates), 1)
})

test('TOU price follows the selected local time through a daylight-saving transition', () => {
  const rates = {
    ...pricing, timeZone: 'America/New_York', timeRates: [{ start: '01:00', end: '02:00', price: .4 }],
  }
  assert.equal(estimatedCost(4, Date.parse('2026-11-01T05:30:00Z'), Date.parse('2026-11-01T06:30:00Z'), rates), 2)
})

test('rates reject overlap and missing base prices and gasoline settings remain optional', () => {
  const timeRates = [{ start: '22:00', end: '07:00', price: .4 }, { start: '06:00', end: '08:00', price: .3 }]
  assert.match(validateSettings({ ...pricing, timeRates }) ?? '', /overlap/)
  assert.match(validateSettings({ ...pricing, rate: null, timeRates }) ?? '', /base rate/)
  assert.match(validateSettings({ ...pricing, efficiency: 0 }) ?? '', /efficiency/)
  assert.match(validateSettings({ ...pricing, timeZone: 'Not/AZone' }) ?? '', /time zone/)
  assert.equal(validateSettings({ ...pricing, rate: 0, gasoline: 0, mpg: 30 }), null)
  assert.equal(gasolineCost(30, pricing), null)
  assert.equal(gasolineCost(30, { ...pricing, gasoline: 3.75, mpg: 30 }), 3.75)
})

const trip: Trip = {
  id: 't', source: 'live', vehicleKey: 'live:A1234567890123456',
  startedAt: at('21:59:00'), updatedAt: at('22:00:30'), endedAt: at('22:00:30'),
  pricing, energy: { used: 1, regen: .25, cost: .1875, usedIntervals: 1, regenIntervals: 1 },
  method: 'counters', quality: [], distance: 3,
}

test('period totals preserve unknown cost and count partial trips', () => {
  const now = new Date(2026, 11, 4, 14)
  const today = +new Date(2026, 11, 4, 11)
  const lastMonth = +new Date(2026, 10, 28, 11)
  const totals = periodTotals([
    { ...trip, endedAt: today, quality: ['telemetry gap'] },
    { ...trip, endedAt: lastMonth },
    { ...trip, endedAt: today, energy: { ...trip.energy, cost: null } },
  ], now)
  assert.deepEqual(totals.map(t => t.cost), [.1875, .1875, .1875, .375])
  assert.equal(totals[0].partial, 2)
  assert.equal(periodTotals([], now)[0].cost, 0)
  assert.equal(periodTotals([{ ...trip, endedAt: today, energy: { ...trip.energy, cost: null } }], now)[0].cost, null)
})

test('CSV has UTC bounds, separate regeneration and only a vehicle suffix', () => {
  const csv = toCsv([trip])
  assert.match(csv, /started_utc/)
  assert.match(csv, /2026-12-01T22:00:30\.000Z/)
  assert.match(csv, /,90,3,0\.75,1,0\.25,0\.1875,/)
  assert.match(csv, /"3456"/)
  assert.doesNotMatch(csv, /A1234567890123456/)
})
