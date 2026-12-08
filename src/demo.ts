import type { Readings, Sample } from './model.ts'

export function createDemo(readings: Readings, driving = false) {
  let odometer = readings.odometer?.value ?? 18_240
  let used = readings.used?.value ?? 3_150
  let regen = readings.regen?.value ?? 235
  let energy = readings.remaining?.value ?? 45.7
  let elapsed = 0
  let previous = 0
  let power = 0
  let speed = 0
  let isDriving = driving

  function frame(at: number): Sample {
    const interval = previous ? (at - previous) / 1000 : 0
    previous = at
    if (isDriving && interval > 0 && interval <= 3) {
      elapsed += interval
      const phase = elapsed % 41
      const nextPower = phase < 6 ? 16 + phase * 4 : phase < 25 ? 15 + 2 * Math.sin(elapsed) : phase < 34 ? -20 : 3
      const nextSpeed = phase < 9 ? 5 + phase * 5 : phase < 27 ? 50 : phase < 34 ? 50 - (phase - 27) * 5.8 : 8
      const from = { power, speed }
      power = nextPower
      speed = nextSpeed
      const delta = (from.power + power) * interval / 7200
      used += Math.max(0, delta)
      regen += Math.max(0, -delta)
      energy -= delta
      odometer += (from.speed + speed) * interval / 7200
    }
    if (!isDriving) { power = 0; speed = 0 }
    const voltage = 363 + Math.sin(elapsed / 12) * 5
    return {
      at,
      fields: {
        gear: isDriving ? 'D' : 'P', odometer, used, regen, speed,
        voltage, current: power * 1000 / voltage,
        soc: Math.max(0, Math.min(100, energy / 58.5 * 100)), remaining: Math.max(0, energy),
      },
    }
  }

  return {
    frame,
    setDriving(next: boolean, at: number) {
      // Close the final observed driving interval before emitting Park.
      const boundary = frame(at)
      if (next && !isDriving) { elapsed = 0; power = 0; speed = 0 }
      isDriving = next
      boundary.fields.gear = next ? 'D' : 'P'
      if (!next) { boundary.fields.current = 0; boundary.fields.speed = 0 }
      return boundary
    },
  }
}
