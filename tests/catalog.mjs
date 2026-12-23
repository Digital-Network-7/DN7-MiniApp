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
export const standby = { device_id: observed.device_id, agent_id: observed.agent_id, ready: true }
export const entitlements = {
  plan: 'free',
  revision: 1,
  starts_at: Date.UTC(2027, 0, 1) / 1000,
  ends_at: null,
  period: { starts_at: Date.UTC(2027, 0, 1) / 1000, ends_at: Date.UTC(2027, 1, 1) / 1000 },
  usage: null,
  plans: [
    ['free', 0, 10, 3],
    ['pro', 99, 30, 2],
    ['ultra', 990, 30, 1],
  ].map(([plan, monthly_fen, speed_mbps, priority]) => ({
    plan,
    monthly_fen,
    yearly_fen: monthly_fen * 10,
    speed_mbps,
    priority,
    monthly_high_speed_bytes: null,
    overage_kbps: null,
  })),
}
export function saved(index) {
  return {
    id: '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
    version: 1,
    name: '快捷指令 ' + index,
    command: '  Example ' + index + '  ',
  }
}
