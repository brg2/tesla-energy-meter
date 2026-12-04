import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  plugins: [{
    name: 'development-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(/^\s*<meta http-equiv="Content-Security-Policy"[^>]+>\n/m, '')
    },
  }],
})
