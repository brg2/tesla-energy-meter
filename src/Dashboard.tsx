import type { ReactNode } from 'react'
import { liveStatus } from './controller.ts'
import type { MeterController } from './controller.ts'
import { decimal, distanceIn, duration, eventTime, money } from './format.ts'
import { gasolineCost } from './pricing.ts'
import { statusText } from './telemetry.ts'
import { hasEnergy, packPower, TELEMETRY_STALE_MS, tripQuality } from './trips.ts'

type State = ReturnType<MeterController['getSnapshot']>

function Metric({ label, value, unit, green }: { label: string; value: ReactNode; unit?: string; green?: boolean }) {
  return (
    <div className={'metric' + (green ? ' positive' : '')}>
      <dt>{label}</dt>
      <dd>{value}{unit && <span className="unit">{unit}</span>}</dd>
    </div>
  )
}

export function Dashboard({ state, meter, openSettings, startDemo }: {
  state: State; meter: MeterController; openSettings: () => void; startDemo: () => void
}) {
  const { tracker, settings, now } = state
  const trip = tracker.active ?? tracker.lastTrip
  if (settings.mode === 'setup') return (
    <section className="onboarding" aria-labelledby="welcome">
      <div className="welcome-meter" aria-hidden="true">$0.00</div>
      <h1 id="welcome">What does this drive cost?</h1>
      <p>Watch your Tesla’s electricity cost as you drive. Set your charging rate and connect a read-only Teslemetry token while parked.</p>
      <div className="actions">
        <button className="primary" onClick={openSettings}>Set up live meter</button>
        <button onClick={startDemo}>Try simulation</button>
      </div>
    </section>
  )

  const demo = settings.mode === 'demo'
  const status = liveStatus(state)
  const activelyReceiving = demo || (state.transport === 'connected' && state.online &&
    state.vehicleState !== 'asleep' && state.vehicleState !== 'offline' && !!state.lastReceipt)
  const power = activelyReceiving ? packPower(tracker.readings, now)?.value : undefined
  const distance = trip?.distance == null ? null : distanceIn(trip.distance, settings.units)
  const knownEnergy = !!trip && hasEnergy(trip)
  const net = knownEnergy ? trip.energy.used - trip.energy.regen : null
  const cost = knownEnergy ? trip.energy.cost : null
  const gasoline = trip ? gasolineCost(trip.distance, trip.pricing) : null
  const savings = gasoline !== null && cost !== null ? gasoline - cost : null
  const quality = trip ? tripQuality(trip) : []
  const paused = !!tracker.active && (tracker.active.awaitingGear || !activelyReceiving ||
    !!state.lastReceipt && now - state.lastReceipt > TELEMETRY_STALE_MS)
  const elapsed = trip ? (trip.endedAt ?? (paused ? trip.updatedAt : Math.max(now, trip.updatedAt))) - trip.startedAt : null
  const battery = tracker.readings.soc?.value
  const remaining = tracker.readings.remaining?.value

  return (
    <section className="dashboard" aria-label="Trip meter">
      <header className="dash-line">
        <div>
          <h1>{demo ? 'Model Y · Simulation' : settings.vehicleName || 'Tesla'}</h1>
          <div className={'connection ' + status.tone} role="status"><i />{status.label}</div>
        </div>
        <div className="last-update">
          <span>Last vehicle update</span>
          <time dateTime={tracker.lastAt ? new Date(tracker.lastAt).toISOString() : undefined}>
            {tracker.lastAt ? eventTime(tracker.lastAt) : '—'}
          </time>
        </div>
      </header>

      {!demo && state.transport === 'blocked' && (
        <p className="notice">{statusText.blocked} <a href="./connectivity.html">Run connection test</a></p>
      )}
      {!demo && (state.transport === 'unauthorized' || state.transport === 'forbidden' || state.transport === 'unavailable') && (
        <p className="notice">{statusText[state.transport]} <button onClick={openSettings}>Open settings</button></p>
      )}

      <div className="meter-layout">
        <div className="hero">
          <p className="hero-label">{tracker.active ? 'Current trip cost' : trip ? 'Last trip cost' : 'Trip cost'}</p>
          <div className="cost" data-testid="trip-cost">{cost === null ? <><span>$</span>—</> : money(cost)}</div>
          <p className="hero-note">
            {trip && trip.pricing.rate === null ? 'Set your electricity rate for a cost estimate' :
              'Estimated electricity cost'}
            {quality.length > 0 && <span className="partial">Partial trip</span>}
            {paused && <span className="partial">Recording paused</span>}
          </p>
          <dl className="hero-detail">
            <Metric label={power !== undefined && power < 0 ? 'Regenerative power' : 'Battery power'}
              value={power === undefined ? '—' : decimal(Math.abs(power), 1)} unit="kW" green={power !== undefined && power < 0} />
            <Metric label="Trip duration" value={elapsed === null ? '—' : duration(elapsed)} />
          </dl>
          {demo && <button className="demo-action" onClick={() => meter.toggleDemo()} disabled={state.tabLocked}>
            {tracker.active ? 'End demo trip' : 'Start demo trip'}
          </button>}
        </div>

        <div className="detail">
          <dl className="metric-grid">
            <Metric label="Net trip energy" value={net === null ? '—' : decimal(net, 3)} unit="kWh" />
            <Metric label="Trip distance" value={distance === null ? '—' : decimal(distance, 2)} unit={settings.units} />
            <Metric label="Average efficiency" value={net === null || !distance ? '—' : decimal(net * 1000 / distance, 0)}
              unit={'Wh/' + settings.units} />
            <Metric label={'Cost per ' + (settings.units === 'mi' ? 'mile' : 'kilometer')}
              value={cost === null || !distance ? '—' : money(cost / distance)} />
            <Metric label="Energy recovered" value={trip?.energy.regenIntervals ? decimal(trip.energy.regen, 3) : '—'}
              unit="kWh" green={!!trip?.energy.regen} />
            <Metric label="Gasoline trip cost" value={money(gasoline)} />
            <Metric label={savings !== null && savings < 0 ? 'Extra vs. gasoline' : 'Savings vs. gasoline'}
              value={money(savings === null ? null : Math.abs(savings))} green={savings !== null && savings > 0} />
            <Metric label="State of charge" value={battery == null ? '—' : decimal(battery, 0)} unit="%" />
            <Metric label="Battery energy left" value={remaining == null ? '—' : decimal(remaining, 1)} unit="kWh" />
          </dl>
          <div className="detail-footer">
            <p>{trip ? (demo ? 'Simulated vehicle readings' :
              trip.method === 'counters' ? 'Energy from vehicle counters' : 'Energy estimated from battery power') :
              'Waiting for a drive'}{quality.length > 0 && ' · ' + quality.join(', ')}</p>
            {trip && <button className="text-button" onClick={() => meter.reset()} disabled={state.tabLocked}>Reset meter</button>}
          </div>
        </div>
      </div>
    </section>
  )
}
