import { useState } from 'react'
import type { Source, Trip, Units } from './model.ts'
import { periodTotals, toCsv } from './history.ts'
import { decimal, distanceIn, duration, money, tripDate } from './format.ts'
import { gasolineCost } from './pricing.ts'
import { hasEnergy } from './trips.ts'

function exportTrips(trips: Trip[], source: Source) {
  const url = URL.createObjectURL(new Blob([toCsv(trips)], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'tesla-energy-meter-' + source + '.csv'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function History({ trips, mode, units }: { trips: Trip[]; mode: string; units: Units }) {
  const [source, setSource] = useState<Source>(mode === 'demo' ? 'demo' : 'live')
  const visible = trips.filter(trip => trip.source === source).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))

  return (
    <section className="screen" aria-labelledby="history-title">
      <header className="screen-head history-head">
        <div><h1 id="history-title">Trip history</h1><p>Completed trips on this device.</p></div>
        <button onClick={() => exportTrips(visible, source)} disabled={!visible.length}>Export CSV</button>
      </header>
      <div className="segment" role="group" aria-label="History source">
        <button aria-pressed={source === 'live'} onClick={() => setSource('live')}>Vehicle</button>
        <button aria-pressed={source === 'demo'} onClick={() => setSource('demo')}>Simulation</button>
      </div>

      <dl className="totals">
        {periodTotals(visible).map(total => <div key={total.label}>
          <dt>{total.label}</dt><dd>{money(total.cost)}</dd>
          {total.partial > 0 && <small>{total.partial} partial or unpriced</small>}
        </div>)}
      </dl>
      {visible.length === 0 ? <p className="empty">No completed {source === 'demo' ? 'simulated ' : ''}trips yet.</p> :
        <div className="trip-list">
          {visible.map(trip => {
            const cost = hasEnergy(trip) ? trip.energy.cost : null
            const gas = gasolineCost(trip.distance, trip.pricing)
            return <details className="trip" key={trip.id}>
              <summary>
                <span><strong>{tripDate(trip.startedAt)}</strong>
                  <small>
                    {trip.distance === null ? 'Distance unavailable' : decimal(distanceIn(trip.distance, units), 2) + ' ' + units}
                    {' · '}{duration((trip.endedAt ?? trip.updatedAt) - trip.startedAt)}
                    {trip.quality.length > 0 && ' · Partial trip'}
                  </small>
                </span>
                <strong>{money(cost)}</strong>
              </summary>
              <dl className="trip-facts">
                <div><dt>Net battery energy</dt><dd>{hasEnergy(trip) ? decimal(trip.energy.used - trip.energy.regen, 3) + ' kWh' : '—'}</dd></div>
                <div><dt>Energy recovered</dt><dd>{trip.energy.regenIntervals ? decimal(trip.energy.regen, 3) + ' kWh' : '—'}</dd></div>
                <div><dt>Gasoline estimate</dt><dd>{money(gas)}</dd></div>
                <div><dt>Savings estimate</dt><dd>{money(gas !== null && cost !== null ? gas - cost : null)}</dd></div>
                <div><dt>Energy source</dt><dd>{trip.source === 'demo' ? 'Simulation' : trip.method === 'counters' ? 'Vehicle counters' : 'Pack power estimate'}</dd></div>
                {trip.quality.length > 0 && <div><dt>Coverage</dt><dd>{trip.quality.join(', ')}</dd></div>}
              </dl>
            </details>
          })}
        </div>}
    </section>
  )
}
