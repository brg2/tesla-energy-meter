import { canRetryConnection, hasFreshLiveReading } from './controller.ts'
import type { MeterController, ViewState } from './controller.ts'
import { ngrokOrigin } from './endpoint-config.ts'
import type { Signals } from './model.ts'
import { VehicleSetup } from './VehicleSetup.tsx'

const transportStates = {
  idle: { label: 'Disconnected', detail: 'Not open', tone: 'warn' },
  connecting: { label: 'Connecting to Teslemetry…', detail: 'Opening stream', tone: 'quiet' },
  connected: { label: 'Stream open · waiting for readings', detail: 'Open, authenticated', tone: 'quiet' },
  reconnecting: { label: 'Stream disconnected · retrying', detail: 'Reconnecting', tone: 'warn' },
  blocked: { label: 'Connection blocked or unreachable', detail: 'Browser could not open the stream', tone: 'warn' },
  unauthorized: { label: 'Token rejected', detail: 'Authentication failed (HTTP 401)', tone: 'warn' },
  forbidden: { label: 'Vehicle access denied', detail: 'Permission denied (HTTP 403)', tone: 'warn' },
  unavailable: { label: 'Stream unavailable', detail: 'Vehicle or stream unavailable', tone: 'warn' },
  limited: { label: 'Teslemetry rate limit', detail: 'Waiting to retry (HTTP 429)', tone: 'warn' },
} as const

const signalGroups: { label: string; fields: (keyof Signals)[] }[] = [
  { label: 'Gear', fields: ['gear'] },
  { label: 'Odometer', fields: ['odometer'] },
  { label: 'Pack current and voltage', fields: ['current', 'voltage'] },
  { label: 'Energy counters', fields: ['used', 'regen'] },
]

function displayStatus(state: ViewState) {
  if (state.settings.mode === 'setup') return { label: 'Live setup incomplete', tone: 'quiet' }
  if (state.settings.mode === 'demo') return { label: 'Simulation · live stream inactive', tone: 'demo' }
  if (state.tabLocked) return { label: 'Open in another tab', tone: 'quiet' }
  if (!state.online) return { label: 'Phone offline', tone: 'warn' }
  if (state.settings.connectionRoute === 'ngrok' && !ngrokOrigin) return { label: 'ngrok tunnel not configured', tone: 'warn' }
  if (!state.hasToken) return { label: 'Token required', tone: 'warn' }
  if (!state.settings.vin) return { label: 'Vehicle VIN required', tone: 'warn' }
  if (state.transport === 'connected') {
    if (state.vehicleState === 'asleep') return { label: 'Stream open · vehicle asleep', tone: 'quiet' }
    if (state.vehicleState === 'offline') return { label: 'Stream open · vehicle offline', tone: 'warn' }
    if (hasFreshLiveReading(state)) return { label: 'Receiving live vehicle data', tone: 'good' }
    if (state.lastLiveReadingAt !== undefined) return { label: 'Stream open · readings stale', tone: 'warn' }
  }
  return transportStates[state.transport]
}

function streamHint(state: ViewState) {
  if (state.settings.mode !== 'live' || state.tabLocked) return ''
  if (!state.online) return 'The meter will retry when your phone reconnects.'
  if (!state.hasToken) return 'Enter a Teslemetry token in Settings.'
  if (!state.settings.vin) return 'Select your Tesla or enter its VIN in Settings.'
  if (state.settings.connectionRoute === 'ngrok' && !ngrokOrigin) return 'This release has no configured ngrok endpoint. Choose Direct Teslemetry in Settings.'
  if (state.settings.connectionRoute === 'ngrok' && state.transport === 'blocked') {
    return 'The app could not reach your ngrok tunnel. Start the tunnel on your Mac Studio and retry.'
  }
  if (state.transport === 'blocked') return 'Teslemetry’s browser access policy can block the stream. The browser test checks access from this site.'
  if (state.transport === 'unauthorized') return 'Teslemetry rejected this token. Check it in Teslemetry and enter a valid token in Settings.'
  if (state.transport === 'forbidden') return 'Check that the token has Vehicle data access and covers the selected Tesla.'
  if (state.transport === 'unavailable') return 'Check the VIN and the vehicle’s Fleet Telemetry setup in the Teslemetry console.'
  if (state.transport === 'connected' && !state.lastLiveReadingAt && state.vehicleState !== 'asleep' && state.vehicleState !== 'offline') {
    return 'Run Check vehicle setup while parked to see which fields Teslemetry has configured and received.'
  }
  return ''
}

function signalStatus(fields: (keyof Signals)[], reports: ViewState['liveFields']) {
  const received = fields.filter(field => reports[field] === 'received').length
  if (received === fields.length) return 'Received'
  if (fields.some(field => reports[field] === 'invalid')) return 'Invalid value reported'
  if (received) return 'One of two fields received'
  return 'Waiting for data'
}

export function Connection({ state, meter, openSettings }: {
  state: ViewState; meter: MeterController; openSettings: () => void
}) {
  const status = displayStatus(state)
  const hint = streamHint(state)
  const useNgrok = state.settings.connectionRoute === 'ngrok'
  const canCheckSetup = state.settings.mode === 'live' && state.online && !state.tabLocked &&
    state.hasToken && !!state.settings.vin && (!useNgrok || !!ngrokOrigin)
  const needsSettings = state.settings.mode !== 'live' || !state.hasToken || !state.settings.vin ||
    state.transport === 'unauthorized' || state.transport === 'forbidden' || (useNgrok && !ngrokOrigin)
  return (
    <section className="connection-panel" aria-label="Teslemetry connection">
      <div className={'connection ' + status.tone} role="status"><i />{status.label}</div>
      {hint && <p className="connection-hint">{hint}</p>}
      <details className="connection-details">
        <summary>Connection details</summary>
        <dl className="connection-facts">
          <dt>Access token</dt>
          <dd>{!state.hasToken ? 'Missing' : state.remembersToken ? 'Remembered on this device' : 'Loaded for this session'}</dd>
          <dt>Selected vehicle</dt>
          <dd>{state.settings.vin ? (state.settings.vehicleName || 'Tesla') + ' · ' + state.settings.vin.slice(-4) : 'Not selected'}</dd>
          <dt>Connection route</dt>
          <dd>{useNgrok ? 'Mac Studio via ngrok' : 'Direct Teslemetry'}</dd>
          <dt>Authenticated stream</dt>
          <dd>{transportStates[state.transport].detail}</dd>
          {state.transport === 'connected' &&
            <><dt>Stream messages received</dt><dd>{state.streamMessages}</dd></>}
        </dl>
        {state.transport === 'connected' && <div className="trip-signals">
          <p>Trip signals on this connection</p>
          <dl className="connection-facts">
            {signalGroups.map(({ label, fields }) => (
              <div key={label}>
                <dt>{label}</dt><dd>{signalStatus(fields, state.liveFields)}</dd>
              </div>
            ))}
          </dl>
        </div>}
        <div className="connection-actions actions">
          {needsSettings && <button type="button" onClick={openSettings}>Open settings</button>}
          {canRetryConnection(state) && <button type="button" onClick={() => meter.retryConnection()}>Retry connection</button>}
          {!useNgrok && <a href="./connectivity.html" target="_blank" rel="noreferrer">Browser test</a>}
        </div>
        {canCheckSetup && <VehicleSetup key={String(useNgrok) + state.settings.vin} meter={meter} />}
      </details>
    </section>
  )
}
