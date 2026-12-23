import { isIP } from 'node:net'
import { toASCII } from 'tr46'

function host(value) {
  if (value.startsWith('[')) return value.endsWith(']') && isIP(value.slice(1, -1)) === 6
  if (isIP(value) === 4) return true
  if (value.length > 253 || !/^[A-Za-z0-9.-]+$/.test(value)) return false
  const labels = value.split('.')
  if (labels.some((s) => !s || s.length > 63 || s.startsWith('-') || s.endsWith('-'))) return false
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/i.test(labels.at(-1))) return false
  const ascii = toASCII(value, {
    useSTD3ASCIIRules: true,
    checkHyphens: true,
    checkBidi: true,
    checkJoiners: true,
    verifyDNSLength: true,
  })
  return ascii === value.toLowerCase()
}

function endpoint(input, pattern) {
  if (typeof input !== 'string') return null
  const parts = pattern.exec(input)
  if (!parts || parts[0] !== input || !host(parts[1])) return null
  if (parts[2] !== undefined && (Number(parts[2]) < 1 || Number(parts[2]) > 65535)) return null
  try {
    return new URL(input)
  } catch {
    return null
  }
}

export function validRelay(url) {
  return !!endpoint(
    url,
    /^wss:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?\/ws\/v1\/terminal$/,
  )
}

export function validateSettings(value) {
  if (
    !value ||
    Object.keys(value).sort().join(',') !== 'origin,relays' ||
    !Array.isArray(value.relays)
  )
    throw new Error('Expected origin and relays only')
  const origin = endpoint(
    value.origin,
    /^https:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?$/,
  )
  if (!origin || origin.origin !== value.origin || value.relays.length > 16)
    throw new Error('Invalid API origin or Relay count')
  const relays = new Set()
  for (const url of value.relays) {
    if (!validRelay(url) || new URL(url).hostname === origin.hostname || relays.has(url))
      throw new Error('Invalid, shared or duplicate Relay destination')
    relays.add(url)
  }
  return { origin: value.origin, relays: [...relays] }
}
// Transfer V1 has a stricter host profile than terminal WSS. File routes
// require canonical HTTPS origins, including the spelling of IPv6 addresses.
export function validFileOrigin(value) {
  const url = endpoint(value, /^https:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/)
  return (
    !!url && value === url.origin && !/^\[::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}\]$/.test(url.hostname)
  )
}

// Build/test boundary only. A Server response can narrow this independently
// checked list but cannot add a destination or allow a shared account host.
export function transferPolicy(origin, files) {
  const clean = validateSettings({ origin, relays: [] })
  const account = new URL(clean.origin).hostname
  if (!Array.isArray(files) || files.length > 16) throw new Error('Invalid transfer origin list')
  const allowed = new Set()
  for (const item of files) {
    if (!validFileOrigin(item) || new URL(item).hostname === account || allowed.has(item))
      throw new Error('Invalid, duplicate or shared transfer host')
    allowed.add(item)
  }
  return Object.freeze({ canonical: validFileOrigin, permits: (value) => allowed.has(value) })
}
// IDNA A-label support stays outside the dependency-free native bundle.
export function validALabels(host) {
  return (
    toASCII(host, {
      useSTD3ASCIIRules: true,
      checkHyphens: false,
      checkBidi: true,
      checkJoiners: true,
      verifyDNSLength: true,
    }) === host
  )
}
