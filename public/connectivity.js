const button = document.querySelector('#probe')
const output = document.querySelector('#result')

button.addEventListener('click', async () => {
  button.disabled = true
  output.textContent = 'Testing from ' + location.origin + '…'
  const results = await Promise.all(['api', 'na', 'eu'].map(async host => {
    const url = 'https://' + host + '.teslemetry.com/sse/5YJYGDEE0MF000000'
    try {
      const response = await fetch(url, {
        headers: { Authorization: 'Bearer invalid-probe-token', Accept: 'text/event-stream' },
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel()
      return host + ': HTTP ' + response.status + ' readable'
    } catch {
      return host + ': browser blocked the request or the network is unavailable'
    }
  }))
  output.textContent = location.origin + '\n' + results.join('\n')
  button.disabled = false
})
