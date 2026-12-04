import { defineConfig, loadEnv } from 'vite'
import { normalizeNgrokOrigin } from './src/endpoint.ts'

export default defineConfig(({ mode }) => {
  const { VITE_TESLA_METER_NGROK_URL: configuredUrl } = loadEnv(mode, process.cwd(), 'VITE_')
  const ngrokOrigin = normalizeNgrokOrigin(configuredUrl)
  if (configuredUrl && !ngrokOrigin) throw new Error('VITE_TESLA_METER_NGROK_URL must be an HTTPS ngrok origin.')

  return {
    base: './',
    plugins: [{
      name: 'telemetry-csp',
      transformIndexHtml(html, context) {
        if (context.server) return html.replace(/^\s*<meta http-equiv="Content-Security-Policy"[^>]+>\n/m, '')
        if (ngrokOrigin) {
          return html.replace('connect-src https://api.teslemetry.com;', 'connect-src https://api.teslemetry.com ' + ngrokOrigin + ';')
        }
        return html
      },
    }],
  }
})
