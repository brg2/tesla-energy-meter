import { useEffect, useRef, useState } from 'react'
import type { MeterController } from './controller.ts'
import { tripDate } from './format.ts'
import type { VehicleDiagnostics } from './telemetry.ts'

function SetupReport({ report }: { report: VehicleDiagnostics }) {
  const { vehicle, configured, cached } = report
  const fields = 'value' in configured ? configured.value : []
  const fieldNames = new Set(fields.map(field => field.name))
  const hasPower = fieldNames.has('PackCurrent') && fieldNames.has('PackVoltage')
  const hasCounters = fieldNames.has('LifetimeEnergyUsed') && fieldNames.has('LifetimeEnergyGainedRegen')
  return (
    <div className="trip-signals">
      <dl className="connection-facts">
        <dt>Vehicle setup</dt>
        <dd>{'value' in vehicle ? vehicle.value : vehicle.error}</dd>
        <dt>Meter fields configured</dt>
        <dd>{'error' in configured ? configured.error : fields.length
          ? fields.map(field => field.seconds === undefined ? field.name : field.name + ' (' + field.seconds + ' s)').join(', ')
          : 'None in this Teslemetry configuration'}</dd>
        <dt>Latest report held by Teslemetry</dt>
        <dd>{'error' in cached ? cached.error : cached.value.latestAt
          ? tripDate(cached.value.latestAt) : 'No dated meter readings in the cache'}</dd>
        <dt>Meter fields in cache</dt>
        <dd>{'error' in cached ? 'Unavailable' : cached.value.fields.join(', ') || 'None reported'}</dd>
      </dl>
      {'value' in configured && (!fieldNames.has('Gear') || !hasPower && !hasCounters) &&
        <p className="connection-hint">Adding PackCurrent and PackVoltage, or both energy counters, starts recording; Gear is optional (display only). Add Odometer for distance.</p>}
      <div className="connection-actions">
        <a href="https://teslemetry.com/console" target="_blank" rel="noreferrer">Open Teslemetry console</a>
      </div>
    </div>
  )
}

export function VehicleSetup({ meter }: { meter: MeterController }) {
  const [report, setReport] = useState<VehicleDiagnostics>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  async function check() {
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setFailed(false)
    setReport(undefined)
    try {
      const result = await meter.checkVehicleSetup(controller.signal)
      if (!controller.signal.aborted) setReport(result)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) setPending(false)
    }
  }

  return (
    <>
      <div className="connection-actions actions">
        <button type="button" disabled={pending} onClick={() => void check()}>
          {pending ? 'Checking vehicle setup…' : 'Check vehicle setup'}
        </button>
      </div>
      <div aria-live="polite">
        {failed && <p className="connection-hint">The setup check did not complete. Try again while parked.</p>}
        {report && <SetupReport report={report} />}
      </div>
    </>
  )
}
