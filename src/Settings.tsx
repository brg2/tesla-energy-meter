import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { MeterController } from './controller.ts'
import { endpointFor, ngrokOrigin } from './endpoint-config.ts'
import type { Settings as Preferences, TimeRate } from './model.ts'
import { validateSettings } from './pricing.ts'
import { discoverVehicles } from './telemetry.ts'
import type { Vehicle } from './telemetry.ts'

type State = ReturnType<MeterController['getSnapshot']>
const optionalNumber = (value: string) => value.trim() === '' ? null : Number(value)

export function Settings({ state, meter, onDone }: { state: State; meter: MeterController; onDone: () => void }) {
  const [draft, setDraft] = useState(state.settings)
  const [token, setToken] = useState('')
  const [restricted, setRestricted] = useState(false)
  const [remember, setRemember] = useState(state.remembersToken)
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [loading, setLoading] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [confirmation, setConfirmation] = useState(false)
  const query = useRef<AbortController | null>(null)
  useEffect(() => () => query.current?.abort(), [])
  const live = draft.mode !== 'demo'
  const disabled = state.tabLocked || state.busy

  const update = <K extends keyof Preferences>(key: K, value: Preferences[K]) =>
    setDraft(old => ({ ...old, [key]: value }))

  const timeRate = <K extends keyof TimeRate>(index: number, key: K, value: TimeRate[K]) =>
    update('timeRates', draft.timeRates.map((rate, i) => i === index ? { ...rate, [key]: value } : rate))

  function checkToken() {
    if (!restricted) return 'Confirm the token has only Vehicle data access.'
    if (!/^[\x21-\x7e]{8,512}$/.test(token.trim())) return 'Enter a valid Teslemetry access token.'
    return ''
  }

  async function listVehicles() {
    const issue = checkToken()
    if (issue) { setFeedback(issue); return }
    const endpoint = endpointFor(draft.connectionRoute)
    if (!endpoint) { setFeedback('This release has no configured ngrok tunnel. Select Direct Teslemetry.'); return }
    query.current?.abort()
    const controller = new AbortController()
    query.current = controller
    setFeedback('')
    setLoading(true)
    try {
      const list = await discoverVehicles(token.trim(), AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]), endpoint)
      if (controller.signal.aborted) return
      setVehicles(list)
      if (list.length === 1) {
        setDraft(old => ({ ...old, vin: list[0].vin, vehicleName: list[0].name }))
      }
      if (list.length === 0) setFeedback('No accessible vehicles were returned for this token.')
    } catch (error) {
      if (!controller.signal.aborted) setFeedback(error instanceof Error ? error.message : 'Vehicle discovery failed.')
    } finally {
      if (query.current === controller) setLoading(false)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next = { ...draft, vin: draft.vin.trim().toUpperCase(), mode: draft.mode === 'setup' ? 'live' as const : draft.mode }
    const issue = validateSettings(next) || (token.trim() ? checkToken() : '') ||
      (next.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(next.vin) ? 'Enter a valid 17-character VIN.' : '')
    if (issue) { setFeedback(issue); return }
    query.current?.abort()
    await meter.saveSettings(next, token.trim() || null, remember)
    onDone()
  }

  async function removeToken() {
    query.current?.abort()
    setLoading(false)
    setVehicles([])
    setToken('')
    setRemember(false)
    setRestricted(false)
    await meter.removeToken()
    setFeedback('Credentials removed from this device.')
  }

  const selected = vehicles.find(vehicle => vehicle.vin === draft.vin)

  return (
    <section className="screen" aria-labelledby="settings-title">
      <header className="screen-head">
        <h1 id="settings-title">Settings</h1>
        <p>Set up the meter while parked. Pricing changes apply to your next trip.</p>
      </header>
      <form className="settings" onSubmit={save} autoComplete="off">
        <fieldset disabled={disabled}>
          <legend>Rates and units</legend>
          <div className="form-grid">
            <label>Electricity <span>USD / kWh</span>
              <input type="number" inputMode="decimal" step="any" min="0" placeholder="Your utility rate"
                value={draft.rate ?? ''} onChange={e => update('rate', optionalNumber(e.target.value))} />
            </label>
            <label>Charging efficiency <span>%</span>
              <input type="number" inputMode="decimal" step="any" min="0.01" max="100" required
                value={Number.isNaN(draft.efficiency) ? '' : draft.efficiency}
                onChange={e => update('efficiency', optionalNumber(e.target.value) ?? NaN)} />
            </label>
            <label>Gasoline <span>USD / US gal</span>
              <input type="number" inputMode="decimal" step="any" min="0" placeholder="Optional"
                value={draft.gasoline ?? ''} onChange={e => update('gasoline', optionalNumber(e.target.value))} />
            </label>
            <label>Comparison vehicle <span>US MPG</span>
              <input type="number" inputMode="decimal" step="any" min="0.01" placeholder="Optional"
                value={draft.mpg ?? ''} onChange={e => update('mpg', optionalNumber(e.target.value))} />
            </label>
            <label>Distance units
              <select value={draft.units} onChange={e => update('units', e.target.value === 'km' ? 'km' : 'mi')}>
                <option value="mi">Miles</option>
                <option value="km">Kilometers</option>
              </select>
            </label>
          </div>
          <details open={draft.timeRates.length > 0 ? true : undefined}>
            <summary>Time-of-use rates</summary>
            <p>Optional daily windows. The base rate covers all other times. The meter applies rates at driving time.</p>
            <label>Tariff time zone
              <input type="text" value={draft.timeZone} onChange={e => update('timeZone', e.target.value)} />
            </label>
            {draft.timeRates.map((rate, index) => (
              <div className="rate-row" key={index}>
                <label>From<input aria-label={'Start of window ' + (index + 1)} type="time" required
                  value={rate.start} onChange={e => timeRate(index, 'start', e.target.value)} /></label>
                <label>To<input aria-label={'End of window ' + (index + 1)} type="time" required
                  value={rate.end} onChange={e => timeRate(index, 'end', e.target.value)} /></label>
                <label>USD / kWh<input aria-label={'Price for window ' + (index + 1)} type="number" inputMode="decimal"
                  min="0" step="any" required value={Number.isNaN(rate.price) ? '' : rate.price}
                  onChange={e => timeRate(index, 'price', optionalNumber(e.target.value) ?? NaN)} /></label>
                <button type="button" onClick={() => update('timeRates', draft.timeRates.filter((_, i) => i !== index))}>Remove</button>
              </div>
            ))}
            <button type="button" onClick={() => update('timeRates', [...draft.timeRates, { start: '16:00', end: '21:00', price: NaN }])}>Add rate window</button>
          </details>
        </fieldset>

        <fieldset disabled={disabled}>
          <legend>Vehicle connection</legend>
          <label>Telemetry source
            <select value={live ? 'live' : 'demo'} onChange={e => update('mode', e.target.value === 'demo' ? 'demo' : 'live')}>
              <option value="live">Teslemetry</option>
              <option value="demo">Simulation</option>
            </select>
          </label>
          {live && <>
            {(ngrokOrigin || draft.connectionRoute === 'ngrok') && <label>Connection route
              <select value={draft.connectionRoute ?? 'direct'} onChange={e => {
                update('connectionRoute', e.target.value === 'ngrok' ? 'ngrok' : 'direct')
              }}>
                <option value="direct">Direct Teslemetry</option>
                <option value="ngrok" disabled={!ngrokOrigin}>Mac Studio via ngrok</option>
              </select>
            </label>}
            {draft.connectionRoute === 'ngrok' && <p className="fine">Start the tunnel on your Mac Studio before using this route. Your Teslemetry token passes through the configured ngrok endpoint in an authorization header.</p>}
            <p>In the <a href="https://teslemetry.com/console/api" target="_blank" rel="noreferrer">Teslemetry console</a>, turn off Full access and grant only Vehicle data. Untick Vehicle location and leave command permissions off.</p>
            <label>Access token
              <input type="password" autoComplete="new-password" autoCapitalize="none" spellCheck={false}
                placeholder={state.hasToken ? 'Token loaded · enter to replace' : 'Restricted Teslemetry token'}
                value={token} onChange={e => { setToken(e.target.value); setRestricted(false) }} />
            </label>
            {token.trim() && <label className="check"><input type="checkbox" checked={restricted}
              onChange={e => setRestricted(e.target.checked)} />I created a token with only Vehicle data enabled.</label>}
            <label className="check"><input type="checkbox" checked={remember}
              onChange={e => setRemember(e.target.checked)} />Remember token on this device</label>
            <p className="fine">By default the token lives in memory until the app closes or reloads. Remembering it stores it unencrypted in this browser’s IndexedDB, where scripts on this origin or someone with access to your browser profile may read it.</p>
            <div className="actions">
              <button type="button" disabled={!token.trim() || loading} onClick={() => void listVehicles()}>
                {loading ? 'Checking…' : 'Find vehicles'}
              </button>
              {state.hasToken && <button type="button" onClick={() => void removeToken()}>Remove credentials</button>}
            </div>
            {vehicles.length > 0 ? <label>Vehicle
              <select value={draft.vin} onChange={e => {
                const vehicle = vehicles.find(item => item.vin === e.target.value)
                setDraft(old => ({ ...old, vin: vehicle?.vin ?? '', vehicleName: vehicle?.name ?? '' }))
              }}>
                <option value="">Select a vehicle</option>
                {vehicles.map(vehicle => <option key={vehicle.vin} value={vehicle.vin}>{vehicle.name} · {vehicle.vin.slice(-4)}</option>)}
              </select>
            </label> : <label>Vehicle VIN
              <input type="text" maxLength={17} spellCheck={false} autoCapitalize="characters" value={draft.vin}
                placeholder="Enter directly or find vehicles"
                onChange={e => setDraft(old => ({ ...old, vin: e.target.value.toUpperCase(), vehicleName: '' }))} />
            </label>}
            {selected?.polling && <p className="notice">This vehicle is set up for provider polling. Set up Fleet Telemetry in the Teslemetry console for live trip data.</p>}
            {selected?.issue && <p className="notice">Teslemetry reports a configuration issue ({selected.issue.replaceAll('_', ' ')}).</p>}
            <p className="fine">After saving, check <strong>Connection details</strong> on the Meter. iOS can pause recording when the app is in the background. <a href="./connectivity.html" target="_blank" rel="noreferrer">Test browser access</a></p>
          </>}
          {!live && <p className="fine">The simulator uses sample rates when a price is blank. Your live rates stay as entered.</p>}
        </fieldset>
        {feedback && <p className="notice" role="status">{feedback}</p>}
        <button className="primary" type="submit" disabled={disabled}>Save settings</button>
      </form>

      <div className="privacy">
        <h2>Local data</h2>
        <p>Trips and settings are stored on this device. Export any trips you want to keep before erasing them.</p>
        {!confirmation ? <button type="button" disabled={disabled} onClick={() => setConfirmation(true)}>Erase local data</button> :
          <div className="actions">
            <button type="button" className="danger" disabled={disabled} onClick={() => void meter.erase().then(onDone)}>Erase trips, settings and token</button>
            <button type="button" onClick={() => setConfirmation(false)}>Cancel</button>
          </div>}
      </div>
    </section>
  )
}
