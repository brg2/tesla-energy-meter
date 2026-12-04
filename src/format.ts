import type { Units } from './model.ts'

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
export const money = (amount: number | null) =>
  amount === null ? '—' : dollars.format(Math.abs(amount) < 0.005 ? 0 : amount)
export const decimal = (value: number, places: number) => value.toLocaleString('en-US', {
  minimumFractionDigits: places, maximumFractionDigits: places,
})
export const distanceIn = (miles: number, units: Units) => units === 'km' ? miles * 1.609344 : miles
export const eventTime = (at: number) => new Date(at).toLocaleTimeString([], {
  hour: 'numeric', minute: '2-digit', second: '2-digit',
})
export const tripDate = (at: number) => new Date(at).toLocaleString([], {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
})

export function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const pad = (value: number) => String(value).padStart(2, '0')
  return [Math.floor(seconds / 3600), pad(Math.floor(seconds / 60) % 60), pad(seconds % 60)].join(':')
}
