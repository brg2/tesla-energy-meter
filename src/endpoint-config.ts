import { directEndpoint, normalizeNgrokOrigin } from './endpoint.ts'
import type { ConnectionRoute, TelemetryEndpoint } from './endpoint.ts'

export const ngrokOrigin = normalizeNgrokOrigin(import.meta.env.VITE_TESLA_METER_NGROK_URL)

export function endpointFor(route?: ConnectionRoute): TelemetryEndpoint | undefined {
  if (route !== 'ngrok') return directEndpoint
  if (ngrokOrigin) return { origin: ngrokOrigin, throughNgrok: true }
}
