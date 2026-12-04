import type { Pricing, Settings, TimeRate } from './model.ts'

const clockTime = /^([01]\d|2[0-3]):[0-5]\d$/
const minuteMs = 60_000
const clocks = new Map<string, Intl.DateTimeFormat>()

function minuteOfDay(time: string) {
  const [hours, minutes] = time.split(':').map(Number)
  return hours * 60 + minutes
}

function applies(rate: TimeRate, minute: number) {
  const start = minuteOfDay(rate.start)
  const end = minuteOfDay(rate.end)
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

function clockMinute(at: number, zone: string) {
  let clock = clocks.get(zone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    })
    clocks.set(zone, clock)
  }
  return minuteOfDay(clock.format(at))
}

export function estimatedCost(kwh: number, start: number, end: number, pricing: Pricing): number | null {
  if (pricing.rate === null) return null
  const wallKwh = kwh / (pricing.efficiency / 100)
  if (!pricing.timeRates.length || start >= end) return wallKwh * pricing.rate

  let priceTime = 0
  for (let at = start; at < end;) {
    const next = Math.min(end, (Math.floor(at / minuteMs) + 1) * minuteMs)
    const minute = clockMinute(at, pricing.timeZone)
    const rate = pricing.timeRates.find(window => applies(window, minute))?.price ?? pricing.rate
    priceTime += rate * (next - at)
    at = next
  }
  return wallKwh * priceTime / (end - start)
}

export function validateSettings(settings: Settings): string | null {
  const validPrice = (price: number | null) => price === null || (Number.isFinite(price) && price >= 0)
  if (!validPrice(settings.rate) || !validPrice(settings.gasoline)) return 'Prices must be zero or greater.'
  if (!Number.isFinite(settings.efficiency) || settings.efficiency <= 0 || settings.efficiency > 100) {
    return 'Charging efficiency must be greater than 0% and at most 100%.'
  }
  if (settings.mpg !== null && (!Number.isFinite(settings.mpg) || settings.mpg <= 0)) {
    return 'Comparison MPG must be greater than zero.'
  }
  if (settings.timeRates.length && settings.rate === null) return 'Enter a base rate for hours outside your time-of-use windows.'
  const minutes = new Set<number>()
  for (const rate of settings.timeRates) {
    if (!clockTime.test(rate.start) || !clockTime.test(rate.end) || rate.start === rate.end || !validPrice(rate.price)) {
      return 'Each time-of-use window needs two different times and a valid price.'
    }
    for (let minute = 0; minute < 1440; minute++) {
      if (!applies(rate, minute)) continue
      if (minutes.has(minute)) return 'Time-of-use windows cannot overlap.'
      minutes.add(minute)
    }
  }
  try {
    clockMinute(Date.now(), settings.timeZone)
  } catch {
    return 'Enter a valid IANA time zone, such as America/Denver.'
  }
  return null
}

export function gasolineCost(miles: number | null, pricing: Pricing) {
  return miles === null || pricing.gasoline === null || pricing.mpg === null
    ? null : miles / pricing.mpg * pricing.gasoline
}
