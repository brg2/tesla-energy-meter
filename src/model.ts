import type { ConnectionRoute } from './endpoint.ts'

export type Gear = 'P' | 'D' | 'R' | 'N'
export type Source = 'live' | 'demo'
export type Units = 'mi' | 'km'

export interface Signals {
  gear: Gear
  voltage: number
  current: number
  odometer: number
  used: number
  regen: number
  soc: number
  remaining: number
}

export type SignalPatch = { [K in keyof Signals]?: Signals[K] | null }
export type Readings = { [K in keyof Signals]?: { at: number; value: Signals[K] | null } }

export interface Sample {
  at: number
  fields: SignalPatch
}

export interface TimeRate {
  start: string
  end: string
  price: number
}

export interface Pricing {
  rate: number | null
  efficiency: number
  timeRates: TimeRate[]
  gasoline: number | null
  mpg: number | null
  timeZone: string
}

export interface Settings extends Pricing {
  units: Units
  mode: Source | 'setup'
  connectionRoute?: ConnectionRoute
  vin: string
  vehicleName: string
}

export const defaultSettings: Settings = {
  mode: 'setup',
  rate: null,
  efficiency: 90,
  timeRates: [],
  gasoline: null,
  mpg: null,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  units: 'mi',
  vin: '',
  vehicleName: '',
}

export const demoPricing: Pricing = {
  ...defaultSettings,
  rate: 0.16,
  gasoline: 3.5,
  mpg: 30,
}

export type Quality = 'joined late' | 'telemetry gap' | 'counter reset' | 'energy unavailable' |
  'distance unavailable' | 'energy boundary missed' | 'distance boundary missed'
export type Method = 'power' | 'counters'
export type Meter = { at: number; value: number }

export interface Energy {
  used: number
  regen: number
  cost: number | null
  usedIntervals: number
  regenIntervals: number
  lastUsedAt?: number
  lastRegenAt?: number
}

export interface Trip {
  id: string
  source: Source
  vehicleKey: string
  startedAt: number
  updatedAt: number
  endedAt?: number
  pricing: Pricing
  method: Method
  energy: Energy
  distance: number | null
  quality: Quality[]
}

export interface ActiveTrip extends Trip {
  meters: Partial<Record<'power' | 'used' | 'regen' | 'odometer', Meter>>
  powerQuality: Quality[]
  counterQuality: Quality[]
  counterEnergy: Energy
  powerEnergy: Energy
  awaitingGear: boolean
  observedAt: number
  gearEvidence?: { at: number; value: Gear }
  recoveryDeadline?: number
}

export interface Tracker {
  readings: Readings
  active?: ActiveTrip
  lastTrip?: Trip
  lastAt?: number
  parkOdometer?: { meter: Meter; hadDistanceGap: boolean }
}
