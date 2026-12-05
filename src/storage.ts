import type { Energy, Settings, Tracker, Trip } from './model.ts'

const database = 'tesla-energy-meter-v1'

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Local storage could not be read.'))
  })
}

function completion(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(new Error('Local storage could not be written.'))
  })
}

function reversePowerEnergy(energy: Energy): Energy {
  return {
    used: energy.regen, regen: energy.used,
    usedIntervals: energy.regenIntervals, regenIntervals: energy.usedIntervals,
    lastUsedAt: energy.lastRegenAt, lastRegenAt: energy.lastUsedAt,
    cost: energy.cost === null ? null : -energy.cost,
  }
}

function correctStoredPower(transaction: IDBTransaction) {
  const trips = transaction.objectStore('trips').openCursor()
  trips.onsuccess = () => {
    const cursor = trips.result
    if (!cursor) return
    const trip: Trip = cursor.value
    if (trip.source === 'live' && trip.method === 'power') {
      trip.energy = reversePowerEnergy(trip.energy)
      cursor.update(trip)
    }
    cursor.continue()
  }
  const trackers = transaction.objectStore('trackers').openCursor()
  trackers.onsuccess = () => {
    const cursor = trackers.result
    if (!cursor) return
    if (String(cursor.key).startsWith('live:')) {
      const tracker: Tracker = cursor.value
      const current = tracker.readings.current
      if (current && current.value !== null) current.value = -current.value
      const active = tracker.active
      if (active) {
        active.powerEnergy = reversePowerEnergy(active.powerEnergy)
        if (active.method === 'power') active.energy = active.powerEnergy
        if (active.meters.power) active.meters.power.value = -active.meters.power.value
      }
      if (tracker.lastTrip?.method === 'power') tracker.lastTrip.energy = reversePowerEnergy(tracker.lastTrip.energy)
      cursor.update(tracker)
    }
    cursor.continue()
  }
}

export async function openStorage() {
  const request = indexedDB.open(database, 2)
  request.onupgradeneeded = event => {
    if (event.oldVersion === 1) {
      correctStoredPower(request.transaction!)
      return
    }
    const db = request.result
    db.createObjectStore('settings')
    db.createObjectStore('trackers')
    db.createObjectStore('trips', { keyPath: 'id' })
    db.createObjectStore('credentials')
  }
  const db = await result(request)
  db.onversionchange = () => db.close()

  return {
    readSettings: () => result<Settings | undefined>(db.transaction('settings').objectStore('settings').get('current')),
    readToken: () => result<string | undefined>(db.transaction('credentials').objectStore('credentials').get('teslemetry')),
    readTracker: (key: string) => result<Tracker | undefined>(db.transaction('trackers').objectStore('trackers').get(key)),
    readTrips: () => result<Trip[]>(db.transaction('trips').objectStore('trips').getAll()),

    saveSettings(settings: Settings, rememberedToken: string) {
      const transaction = db.transaction(['settings', 'credentials'], 'readwrite')
      const done = completion(transaction)
      transaction.objectStore('settings').put(settings, 'current')
      const credentials = transaction.objectStore('credentials')
      if (rememberedToken) credentials.put(rememberedToken, 'teslemetry')
      else credentials.delete('teslemetry')
      return done
    },

    saveTracker(key: string, tracker: Tracker, newTrip?: Trip) {
      const transaction = db.transaction(['trackers', 'trips'], 'readwrite')
      const done = completion(transaction)
      transaction.objectStore('trackers').put(tracker, key)
      if (newTrip) transaction.objectStore('trips').put(newTrip)
      return done
    },

    clear() {
      const tables = ['settings', 'trackers', 'trips', 'credentials']
      const transaction = db.transaction(tables, 'readwrite')
      const done = completion(transaction)
      for (const name of tables) transaction.objectStore(name).clear()
      return done
    },
  }
}

export type LocalStorage = Awaited<ReturnType<typeof openStorage>>
