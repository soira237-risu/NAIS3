// Container health check (Dockerfile HEALTHCHECK). The slim image has no curl, so Node asks the
// server's own /healthz, which answers 200 once the database is open.
//
// The server checks Host against NAIS_ALLOWED_HOSTS when that is set, so the request names the
// first allowed host; otherwise it uses the address it connects to.
const http = require('node:http')

const port = Number(process.env.NAIS_PORT?.trim() || '8080')
const allowed = (process.env.NAIS_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .find(Boolean)

const request = http.get(
  {
    host: '127.0.0.1',
    port,
    path: '/healthz',
    headers: { host: allowed || `127.0.0.1:${port}` },
    timeout: 4000
  },
  (response) => {
    response.resume()
    process.exit(response.statusCode === 200 ? 0 : 1)
  }
)
request.on('timeout', () => request.destroy(new Error('timed out')))
request.on('error', (error) => {
  console.error(`healthcheck: ${error.message}`)
  process.exit(1)
})
