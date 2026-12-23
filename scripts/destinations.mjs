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
