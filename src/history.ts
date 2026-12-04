import type { Trip } from './model.ts'
import { gasolineCost } from './pricing.ts'
import { hasEnergy } from './trips.ts'

export function periodTotals(trips: Trip[], now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const week = new Date(today)
  week.setDate(today.getDate() - (today.getDay() + 6) % 7)
  const month = new Date(now.getFullYear(), now.getMonth(), 1)
  return [
    ['Today', +today], ['This week', +week], ['This month', +month], ['Lifetime', 0],
  ].map(([label, start]) => {
    const recent = trips.filter(trip => (trip.endedAt ?? 0) >= Number(start) && (trip.endedAt ?? 0) <= +now)
    const priced = recent.filter(trip => hasEnergy(trip) && trip.energy.cost !== null)
    return {
      label: String(label),
      cost: priced.length ? priced.reduce((sum, trip) => sum + (trip.energy.cost ?? 0), 0) : recent.length ? null : 0,
      partial: recent.filter(trip => trip.quality.length || !hasEnergy(trip) || trip.energy.cost === null).length,
    }
  })
}

export function toCsv(trips: Trip[]) {
  const columns = [
    'source', 'vehicle_suffix', 'started_utc', 'ended_utc', 'duration_seconds', 'distance_mi',
    'net_battery_kwh', 'discharge_kwh', 'regen_kwh', 'estimated_electricity_usd', 'estimated_gasoline_usd',
    'estimated_savings_usd', 'energy_method', 'quality', 'charging_efficiency_pct', 'base_usd_per_kwh', 'tariff_time_zone',
  ]
  const lines = trips.map(trip => {
    const energy = hasEnergy(trip)
    const gas = gasolineCost(trip.distance, trip.pricing)
    const cost = energy ? trip.energy.cost : null
    return [
      trip.source, trip.source === 'live' ? trip.vehicleKey.slice(-4) : '',
      new Date(trip.startedAt).toISOString(), new Date(trip.endedAt ?? trip.updatedAt).toISOString(),
      ((trip.endedAt ?? trip.updatedAt) - trip.startedAt) / 1000, trip.distance,
      energy ? trip.energy.used - trip.energy.regen : null,
      trip.energy.usedIntervals ? trip.energy.used : null,
      trip.energy.regenIntervals ? trip.energy.regen : null,
      cost, gas, gas !== null && cost !== null ? gas - cost : null,
      trip.method, trip.quality.join('; '), trip.pricing.efficiency, trip.pricing.rate, trip.pricing.timeZone,
    ]
  })
  return [columns, ...lines].map(row => row.map(cell => {
    if (typeof cell === 'number') return Number(cell.toFixed(6))
    let value = cell ?? ''
    if (/^[=+\-@\t\r]/.test(value)) value = "'" + value
    return '"' + value.replaceAll('"', '""') + '"'
  }).join(',')).join('\r\n') + '\r\n'
}
