import type { IncomingMessage } from 'node:http'

// Request checks for a server without its own login (it is reached only inside the tailnet).
// They stop other web pages from driving the API through the user's browser:
// - Host must be one of NAIS_ALLOWED_HOSTS when that list is set (blocks DNS rebinding).
// - A request that changes state, or opens the event stream, must come from this server's own
//   page when the browser says where it comes from (Origin). No CORS headers are ever sent, so a
//   cross-site script cannot read responses either.

/** Parses NAIS_ALLOWED_HOSTS (comma separated). null = every Host is accepted. */
export function parseAllowedHosts(value: string | undefined): string[] | null {
  const hosts = (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  return hosts.length > 0 ? hosts : null
}

type HostParts = { hostname: string; port: string }

/** Splits a Host header value (`name`, `name:port`, `[v6]:port`). null if malformed. */
export function splitHost(value: string): HostParts | null {
  const host = value.trim().toLowerCase()
  if (!host) return null
  const bracketed = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/.exec(host)
  if (bracketed) return { hostname: bracketed[1], port: bracketed[2] ?? '' }
  const plain = /^([^:[\]/\s@]+)(?::(\d{1,5}))?$/.exec(host)
  if (plain) return { hostname: plain[1], port: plain[2] ?? '' }
  return null
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value
  // A proxy chain may append values: `X-Forwarded-Host: a, b` — the first is the client's
  return first?.split(',')[0]?.trim() || undefined
}

/**
 * Host check against the allowed list. An entry without a port matches the host on any port
 * (`nas.example.ts.net` matches `nas.example.ts.net:8443`); an entry with a port matches only it.
 */
export function isHostAllowed(host: string | undefined, allowed: string[] | null): boolean {
  if (!allowed) return true
  if (!host) return false
  const parts = splitHost(host)
  if (!parts) return false
  const full = parts.port ? `${parts.hostname}:${parts.port}` : parts.hostname
  return allowed.some((entry) => entry === full || entry === parts.hostname)
}

/**
 * True when the request has no Origin header (same-origin GET, curl) or its Origin names the
 * same host as the request. The scheme is not compared: behind `tailscale serve` the page is
 * https while the proxied request reaches this server as plain http. When a proxy rewrites Host,
 * the X-Forwarded-Host it adds is compared as well (a cross-site page cannot set that header
 * without a CORS preflight, which this server never approves).
 */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const origin = firstHeader(req.headers.origin)
  if (origin === undefined) return true
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  const originHost = url.hostname.toLowerCase()
  const originPort = url.port || defaultPort
  const candidates = [firstHeader(req.headers.host), firstHeader(req.headers['x-forwarded-host'])]
  return candidates.some((candidate) => {
    if (!candidate) return false
    const parts = splitHost(candidate)
    // A Host without a port uses the scheme's default, which is the Origin's scheme
    return (
      parts !== null && parts.hostname === originHost && (parts.port || defaultPort) === originPort
    )
  })
}
