import type { ReactNode } from 'react'
import { hasFreshLiveReading } from './controller.ts'
import type { MeterController } from './controller.ts'
import { Connection } from './Connection.tsx'
import { decimal, distanceIn, duration, eventTime, money } from './format.ts'
import { gasolineCost } from './pricing.ts'
import { hasEnergy, packPower, tripQuality } from './trips.ts'

type State = ReturnType<MeterController['getSnapshot']>

function Metric({ label, value, unit, green }: { label: string; value: ReactNode; unit?: string; green?: boolean }) {
  return (
    <div className={'metric' + (green ? ' positive' : '')}>
      <dt>{label}</dt>
      <dd>{value}{unit && <span className="unit">{unit}</span>}</dd>
    </div>
  )
}

const DIAL_MAX_KW = 150

function PowerDial({ value, label }: { value?: number; label: string }) {
  // Bidirectional dial: needle rests at top-center (0), swings right for discharge, left for charge.
  const clamped = value === undefined ? 0 : Math.max(-DIAL_MAX_KW, Math.min(DIAL_MAX_KW, value))
  const angle = clamped / DIAL_MAX_KW * 120
  const display = value === undefined ? '—' : decimal(Math.abs(value), 1)
  const charging = value !== undefined && value < 0
  return (
    <div className={'dial' + (charging ? ' recovery' : '')} role="img" data-testid="power-dial"
      aria-label={label + (value === undefined ? ' unavailable' : ' ' + display + ' kW')}>
      <svg viewBox="0 0 240 222" aria-hidden="true">
        <g transform="translate(120 116)">
          <circle r="113" fill="#080a0c" stroke="#2d343a" />
          <g transform="rotate(150)" fill="none" strokeWidth="6">
            <circle r="105" pathLength="360" stroke="#313940" strokeDasharray="240 360" />
            <circle className="sweep" r="105" pathLength="360" stroke="currentColor"
              strokeDasharray="240 360" strokeDashoffset={240 * (1 - Math.abs(clamped) / DIAL_MAX_KW)} />
          </g>
          {value !== undefined && <g className="needle" style={{ transform: 'rotate(' + angle + 'deg)' }}>
            <path d="M -3 5 L 0 -99 L 3 5 Z" fill="currentColor" />
            <circle r="8" fill="#101418" stroke="currentColor" strokeWidth="3" />
          </g>}
          {Array.from({ length: 25 }, (_, index) => {
            const major = index % 4 === 0
            const rotation = -120 + index * 240 / 24
            const kw = Math.abs(index - 12) * DIAL_MAX_KW / 12
            return <g key={index} transform={'rotate(' + rotation + ')'}>
              <line y1="-98" y2={major ? -85 : -92} stroke={major ? '#eef3fa' : '#77818b'} strokeWidth={major ? 2 : 1} />
              {major && <text transform={'translate(0 -72) rotate(' + -rotation + ')'} y="5"
                paintOrder="stroke" stroke="#080a0c" strokeWidth="4" fill="#c5cdd4" fontSize="15">{kw}</text>}
            </g>
          })}
          <text y="52" fill={value ? 'currentColor' : '#e5e9ed'} fontSize={display.length > 4 ? 30 : 36} fontWeight="650">{display}</text>
          <text y="73" fill="#aab4bc" fontSize="15">kW</text>
        </g>
      </svg>
      <span>{label}</span>
    </div>
  )
}

function BatteryIndicator({ soc, remaining }: { soc: number; remaining?: number }) {
  const level = Math.max(0, Math.min(100, soc))
  return (
    <div className="battery" data-testid="battery-indicator">
      <div className="battery-bar" role="img" aria-label={`Battery charge ${decimal(level, 0)} percent`}>
        <span className="battery-fill" style={{ width: level + '%' }} />
      </div>
      <span className="battery-value">{decimal(level, 0)}<span className="unit">%</span></span>
      {remaining !== undefined && <span className="battery-remaining">{decimal(remaining, 1)} kWh left</span>}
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
      <Connection state={state} meter={meter} openSettings={openSettings} />
    </section>
  )

  const demo = settings.mode === 'demo'
  const activelyReceiving = demo || hasFreshLiveReading(state)
  const speed = state.speed
  const speedAvailable = speed?.mph != null && Math.abs(now - speed.at) <= 5000 &&
    (demo || (state.online && state.transport === 'connected' && state.vehicleState !== 'offline' && state.vehicleState !== 'asleep'))
  const lastReading = demo ? tracker.lastAt : state.lastSeenLiveAt
  const power = activelyReceiving ? packPower(tracker.readings, now)?.value : undefined
  const distance = trip?.distance == null ? null : distanceIn(trip.distance, settings.units)
  const knownEnergy = !!trip && hasEnergy(trip)
  const net = knownEnergy ? trip.energy.used - trip.energy.regen : null
  const cost = knownEnergy ? trip.energy.cost : null
  const gasoline = trip ? gasolineCost(trip.distance, trip.pricing) : null
  const savings = gasoline !== null && cost !== null ? gasoline - cost : null
  const quality = trip ? tripQuality(trip) : []
  const paused = !!tracker.active && (tracker.active.awaitingGear || !activelyReceiving)
  const elapsed = trip ? (trip.endedAt ?? (paused ? trip.updatedAt : Math.max(now, trip.updatedAt))) - trip.startedAt : null
  const battery = tracker.readings.soc?.value
  const remaining = tracker.readings.remaining?.value
  let waiting = 'Waiting for a drive'
  if (!demo && !activelyReceiving) waiting = 'Waiting for live vehicle data'
  else if (!demo && activelyReceiving && !trip) {
    // Gear is no longer a prerequisite; show a meaningful message when no usable energy signal exists
    const hasPower = power !== undefined
    const hasStoredEnergy = tracker.readings.used?.value != null || tracker.readings.regen?.value != null
    if (hasPower || hasStoredEnergy) {
      waiting = 'Waiting for usable energy data'
    } else {
      waiting = 'Waiting for a drive'
    }
  }
  const energySource = demo ? 'Simulated vehicle readings' :
    trip?.method === 'counters' ? 'Energy from vehicle counters' : 'Energy estimated from battery power'

  return (
    <section className="dashboard" aria-label="Trip meter">
      <header className="dash-line">
        <div>
          <h1>{demo ? 'Model Y · Simulation' : settings.vehicleName || (settings.vin ? 'Tesla · ' + settings.vin.slice(-4) : 'Tesla')}</h1>
        </div>
        <div className="last-update">
          <span>{demo ? 'Last demo update' : 'Last live reading'}</span>
          <time dateTime={lastReading ? new Date(lastReading).toISOString() : undefined}>
            {lastReading ? eventTime(lastReading) : '—'}
          </time>
        </div>
      </header>

      <Connection state={state} meter={meter} openSettings={openSettings} />

      <div className="cluster">
        <div className="hero">
          <p className="hero-label">{tracker.active ? 'Current trip cost' : trip ? 'Last trip cost' : 'Trip cost'}</p>
          <div className="cost" data-testid="trip-cost">{cost === null ? <><span>$</span>—</> : money(cost)}</div>
          <p className="hero-note">
            {trip && trip.pricing.rate === null ? 'Set your electricity rate for a cost estimate' :
              'Estimated electricity cost'}
            {quality.length > 0 && <span className="partial">Partial trip</span>}
            {paused && <span className="partial">Recording paused</span>}
          </p>
          <div className="power-gauge" data-testid="power-gauge">
            <PowerDial value={power} label={power === undefined ? 'Battery power' :
              power < 0 ? (tracker.active ? 'Regenerative power' : 'Power into battery') : 'Battery discharge'} />
          </div>
          <dl className="hero-detail">
            <Metric label="Vehicle speed" value={speedAvailable && speed.mph !== null ? decimal(distanceIn(speed.mph, settings.units), 0) : '—'}
              unit={settings.units === 'mi' ? 'mph' : 'km/h'} />
            <Metric label="Trip duration" value={elapsed === null ? '—' : duration(elapsed)} />
          </dl>
          {battery != null && <BatteryIndicator soc={battery} remaining={remaining ?? undefined} />}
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
            {battery === undefined && <>
              <Metric label="State of charge" value={battery == null ? '—' : decimal(battery, 0)} unit="%" />
              <Metric label="Battery energy left" value={remaining == null ? '—' : decimal(remaining, 1)} unit="kWh" />
            </>}
          </dl>
          <div className="detail-footer">
            <p>{!trip ? waiting : tracker.active && !knownEnergy ? 'Waiting for usable energy readings' : energySource}
              {quality.length > 0 && ' · ' + quality.join(', ')}</p>
            {trip && <button className="text-button" onClick={() => meter.reset()} disabled={state.tabLocked}>Reset meter</button>}
          </div>
        </div>
      </div>
    </section>
  )
}