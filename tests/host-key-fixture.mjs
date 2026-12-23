import { host, identity } from './catalog.mjs'
import { response } from './peer.mjs'
export const keyPath = '/api/v1/host-keys/' + host.id
export const profile = {
  device_id: host.id,
  device_version: host.version,
  identity_id: identity.id,
  identity_version: identity.version,
  host: host.host,
  port: host.port,
  algorithm: 'ssh-ed25519',
  fingerprint: 'SHA256:' + 'A'.repeat(43),
}
export const previous = { ...profile, fingerprint: 'SHA256:' + 'B'.repeat(42) + 'E' }
export function record(state = 'pending', version = 1, changed = {}) {
  return {
    version,
    source: 'operator',
    state,
    target: profile,
    previous: state === 'changed' ? previous : null,
    ...changed,
  }
}
export const reviewed = (data) => ({
  ...response(data),
  etag: '"' + data.version + '"',
  cacheControl: 'no-store',
})
export const missing = response({ error: { code: 'not_found' } }, 404)
