import { ids, utc } from './shared.mjs'
import { host, identity, user } from './catalog.mjs'
import api from '../dist/core/server.js'
import { transferPolicy } from '../scripts/destinations.mjs'

export const accountOrigin = 'https://account.example.invalid'
export const fileOrigin = 'https://files.example.invalid:17445'
export const policy = transferPolicy(accountOrigin, [fileOrigin])
export const catalog = { devices: [host], identities: [identity] }
export const binding = { device_id: host.id, identity_id: identity.id }
export const target = {
  ...binding,
  device_version: host.version,
  identity_version: identity.version,
  operations: ['list', 'download', 'upload'],
  relay_origin: fileOrigin,
  max_bytes: '1048576',
}
export const make = (operation, path = '目录/name.txt', bytes = '5') => ({
  ...binding,
  operation,
  path,
  ...(operation === 'upload' ? { upload_bytes: bytes } : {}),
})
export const grant = (operation, id = ids[12]) => ({
  transfer_id: id,
  operation,
  relay_url: fileOrigin + '/transfer/v1/' + operation + '/' + id,
  ticket: 'dn7f1_' + 'A'.repeat(43),
  expires_at: new Date(utc + 30_000).toISOString(),
})
export const record = (operation, phase, confirmed = '0', sequence = '0') => ({
  transfer_id: ids[12],
  operation,
  phase,
  confirmed_bytes: confirmed,
  sequence,
  cleanup_pending: false,
})
export const result = (body, status = 200) => ({ status, body: JSON.stringify(body) })
export async function peer(custom = () => undefined, options = {}) {
  const calls = []
  const session = {
    'auth/me': user,
    devices: { items: [host], next_cursor: null },
    identities: { items: [identity], next_cursor: null },
    'agent/devices': { enabled: false, items: [] },
    'sessions/capabilities': { items: [] },
    'transfers/capabilities': { items: [target] },
  }
  let invalidated = 0
  const client = new api.Server(
    async (request) => {
      calls.push(request)
      const path = request.path.slice('/api/v1/'.length)
      const reply = custom(path, request)
      if (reply !== undefined) return reply
      if (session[path]) return result(session[path])
      if (path === 'host-keys/' + host.id) return result({ error: { code: 'not_found' } }, 404)
      if (path === 'transfers') return result(grant(JSON.parse(request.body).operation), 201)
      throw new Error('unexpected server route')
    },
    () => false,
    async () => ids[13],
    () => invalidated++,
  )
  await client.load()
  const control = options.unopened ? undefined : await client.files(options.policy ?? policy)
  return { client, control, calls, invalidated: () => invalidated }
}
