export type ConnectionRoute = 'direct' | 'ngrok'

export interface TelemetryEndpoint {
  origin: string
  throughNgrok: boolean
}

export const directEndpoint: TelemetryEndpoint = {
  origin: 'https://api.teslemetry.com',
  throughNgrok: false,
}

export function normalizeNgrokOrigin(value?: string) {
  if (!value?.trim()) return
  try {
    const url = new URL(value.trim())
    const isNgrokHost = /^[a-z0-9-]+\.(?:ngrok-free\.(?:app|dev)|ngrok\.(?:app|dev|io))$/.test(url.hostname)
    if (url.protocol === 'https:' && isNgrokHost && !url.username && !url.password &&
        !url.port && !url.search && !url.hash && url.pathname === '/') return url.origin
  } catch {
    return
  }
}
