import { ids, endpoint } from './shared.mjs'

export const user = {
  user: { id: ids[3], email: 'first@example.invalid', plan: 'free' },
  csrf_token: 'a'.repeat(43),
}
export const host = {
  id: ids[4],
  version: 2,
  name: 'Alpha',
  host: '2001:db8::1',
  port: 22,
  group: 'Operations',
  tags: ['linux'],
  identity_id: ids[5],
}
export const identity = {
  id: ids[5],
  version: 3,
  name: 'Login',
  username: 'operator',
  kind: 'private_key',
}
export const capability = {
  device_id: host.id,
  device_version: 2,
  identity_id: identity.id,
  identity_version: 3,
  relay_url: endpoint,
}
export const observed = {
  device_id: ids[6],
  device_name: 'Lab NAS',
  agent_id: ids[7],
  online: true,
  metrics: {
    elapsed_ms: 1000,
    cpu_busy_bp: 2500,
    memory: { total_bytes: '200', available_bytes: '100' },
    root_filesystem: { total_bytes: '500', available_bytes: '100', used_bytes: '300' },
    network: { received_bytes: '0', sent_bytes: '18446744073709551615' },
  },
}
