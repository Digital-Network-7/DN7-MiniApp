import { count, atMost, sum, usageBasisPoints } from './binary'
import { check } from './fault'
import { integer, oneOf, shape, text, uuid } from './json'

export interface Account {
  id: string
  email: string
  plan: 'free' | 'pro' | 'ultra'
}
export interface Device {
  id: string
  version: number
  name: string
  host: string
  port: number
  group: string
  tags: string[]
  identity_id: string | null
}
export interface Identity {
  id: string
  version: number
  name: string
  username: string
  kind: 'password' | 'private_key'
}
export interface Capability {
  device_id: string
  device_version: number
  identity_id: string
  identity_version: number
  relay_url: string
}
export interface Metrics {
  elapsed_ms: number
  cpu_busy_bp?: number
  memory: { total_bytes: string; available_bytes: string }
  root_filesystem: { total_bytes: string; used_bytes: string; available_bytes: string }
  network: { received_bytes: string; sent_bytes: string; receive_bps?: string; send_bps?: string }
}
export interface Agent {
  device_id: string
  agent_id: string
  device_name: string
  online: boolean
  metrics?: Metrics
  standby?: boolean
}
export interface SessionInfo {
  account: Account
  csrf: string
}
export interface Catalog {
  account: Account
  devices: Device[]
  identities: Identity[]
  agents: Agent[]
  capabilities: Capability[]
  agentEnabled: boolean
  agentAfter?: string
  agentNext?: string
}

export function label(value: unknown, max: number, min = 1): string {
  const s = text(value, max, min)
  check(!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(s))
  return s
}

// Agent V1 uses Unicode White_Space. ECMAScript additionally trims
// U+FEFF. The extra U+0085 case on the Rust side is already a control.
export function agentName(value: unknown) {
  const name = label(value, 80)
  check(!/^[^\S\ufeff]|[^\S\ufeff]$/.test(name))
  return name
}

export function sessionInfo(value: unknown): SessionInfo {
  const data = shape(value, ['user', 'csrf_token'])
  const user = shape(data.user, ['email', 'id', 'plan'])
  const csrf = text(data.csrf_token, 43, 43)
  check(/^[a-zA-Z0-9_-]{43}$/.test(csrf))
  return {
    account: {
      id: uuid(user.id),
      email: label(user.email, 254),
      plan: oneOf(user.plan, ['free', 'pro', 'ultra'] as const),
    },
    csrf,
  }
}

export function device(value: unknown): Device {
  const d = shape(value, ['id', 'version', 'name', 'host', 'port', 'group', 'tags', 'identity_id'])
  check(Array.isArray(d.tags) && d.tags.length <= 16)
  return {
    id: uuid(d.id),
    version: integer(d.version, 1),
    name: label(d.name, 80),
    host: label(d.host, 253),
    port: integer(d.port, 1, 65535),
    group: label(d.group, 64, 0),
    tags: d.tags.map((v) => label(v, 32)),
    identity_id: d.identity_id === null ? null : uuid(d.identity_id),
  }
}
export function identity(value: unknown): Identity {
  const d = shape(value, ['id', 'version', 'name', 'username', 'kind'])
  return {
    id: uuid(d.id),
    version: integer(d.version, 1),
    name: label(d.name, 80),
    username: label(d.username, 64),
    kind: oneOf(d.kind, ['password', 'private_key'] as const),
  }
}
function capability(value: unknown): Capability {
  const v = shape(value, [
    'device_id',
    'device_version',
    'identity_id',
    'identity_version',
    'relay_url',
  ])
  return {
    device_id: uuid(v.device_id),
    device_version: integer(v.device_version, 1),
    identity_id: uuid(v.identity_id),
    identity_version: integer(v.identity_version, 1),
    relay_url: label(v.relay_url, 320),
  }
}

function metrics(value: unknown): Metrics {
  const m = shape(value, ['elapsed_ms', 'memory', 'root_filesystem', 'network'], ['cpu_busy_bp'])
  const memory = shape(m.memory, ['total_bytes', 'available_bytes'])
  const disk = shape(m.root_filesystem, ['total_bytes', 'used_bytes', 'available_bytes'])
  const network = shape(m.network, ['received_bytes', 'sent_bytes'], ['receive_bps', 'send_bps'])
  const result: Metrics = {
    elapsed_ms: integer(m.elapsed_ms, 1, 0xffffffff),
    ...(m.cpu_busy_bp === undefined ? {} : { cpu_busy_bp: integer(m.cpu_busy_bp, 0, 10000) }),
    memory: {
      total_bytes: count(memory.total_bytes),
      available_bytes: count(memory.available_bytes),
    },
    root_filesystem: {
      total_bytes: count(disk.total_bytes),
      used_bytes: count(disk.used_bytes),
      available_bytes: count(disk.available_bytes),
    },
    network: { received_bytes: count(network.received_bytes), sent_bytes: count(network.sent_bytes) },
  }
  // Counter rollover and rate availability are independent by direction.
  if (network.receive_bps !== undefined) result.network.receive_bps = count(network.receive_bps)
  if (network.send_bps !== undefined) result.network.send_bps = count(network.send_bps)
  const { memory: ram, root_filesystem: root } = result
  check(ram.total_bytes !== '0' && atMost(ram.available_bytes, ram.total_bytes))
  check(
    root.total_bytes !== '0' && atMost(sum(root.available_bytes, root.used_bytes), root.total_bytes),
  )
  return result
}
function agent(value: unknown): Agent {
  const a = shape(value, ['device_id', 'agent_id', 'device_name', 'online'], ['metrics'])
  check(typeof a.online === 'boolean' && (a.online || a.metrics === undefined))
  return {
    device_id: uuid(a.device_id),
    agent_id: uuid(a.agent_id),
    device_name: agentName(a.device_name),
    online: a.online,
    ...(a.metrics === undefined ? {} : { metrics: metrics(a.metrics) }),
  }
}

function unique<T extends { device_id: string }>(raw: unknown, read: (v: unknown) => T): T[] {
  check(Array.isArray(raw) && raw.length <= 2048)
  const items = raw.map(read)
  check(new Set(items.map((item) => item.device_id)).size === items.length)
  return items
}
// Navigation never follows a server-supplied URL. Only a complete ordered
// page can yield a device ID to use as the next keyset anchor.
function directoryPage(items: { device_id: string }[], cursor: unknown, selector: string) {
  const next = cursor === undefined ? '' : uuid(cursor)
  check(items.length <= 128)
  if (selector || next) {
    let previous = selector && selector !== 'online' ? uuid(selector) : ''
    for (const { device_id } of items) {
      check(device_id > previous)
      previous = device_id
    }
    check(!next || (selector !== 'online' && items.length === 128 && previous === next))
  }
  return next
}

// Agent installation IDs change on replacement, even if the device ID
// remains the same. Never attach a stale readiness signal by device alone.
export function withRoutes(devices: Agent[], raw: unknown, selector = ''): Agent[] {
  const page = shape(raw, ['items'], ['next_cursor'])
  const entries = unique(page.items, (value) => {
    const item = shape(value, ['device_id', 'agent_id', 'ready'])
    check(typeof item.ready === 'boolean')
    return { device_id: uuid(item.device_id), agent_id: uuid(item.agent_id), ready: item.ready }
  })
  check(new Set(entries.map((item) => item.agent_id)).size === entries.length)
  directoryPage(entries, page.next_cursor, selector)
  const routes = new Map(entries.map((row) => [row.device_id, row]))
  return devices.map((device) => {
    const state = routes.get(device.device_id)
    const current = { ...device }
    delete current.standby
    if (device.online && state?.agent_id === device.agent_id) current.standby = state.ready
    return current
  })
}

export function agents(value: unknown, selector = '') {
  const a = shape(value, ['enabled', 'items'], ['next_cursor'])
  check(typeof a.enabled === 'boolean')
  const items = unique(a.items, agent)
  check(new Set(items.map((i) => i.agent_id)).size === items.length)
  if (selector === 'online') check(items.every((i) => i.online))
  const next = directoryPage(items, a.next_cursor, selector)
  return { enabled: a.enabled, items, ...(next ? { next_cursor: next } : {}) }
}
export function capabilities(value: unknown) {
  return unique(shape(value, ['items']).items, capability)
}

export function resolve(catalog: Catalog, id: string): Capability | undefined {
  const d = catalog.devices.find((d) => d.id === id)
  const identity = catalog.identities.find((i) => i.id === d?.identity_id)
  if (!d || !identity) return undefined
  return catalog.capabilities.find(
    (c) =>
      c.device_id === id &&
      c.device_version === d.version &&
      c.identity_id === identity.id &&
      c.identity_version === identity.version,
  )
}

export interface Row {
  id: string
  kind: 'ssh' | 'agent'
  name: string
  detail: string
  favorite: boolean
  recent: boolean
  available: boolean
  reviewable: boolean
}

// Keep preferences in the live account scope only. Saved records are fetched
// from Server. The client has no persistent copy of usernames or addresses.
export class Library {
  private account: string | undefined
  private pins = new Set<string>()
  private recents: string[] = []
  private rows: Row[] = []
  reset() {
    this.account = undefined
    this.pins.clear()
    this.recents = []
    this.rows = []
  }
  update(catalog: Catalog) {
    if (catalog.account.id !== this.account) this.reset()
    this.account = catalog.account.id
    const connected = (id: string) => this.recents.includes(id)
    const identities = new Map(catalog.identities.map((i) => [i.id, i.version]))
    const capabilities = new Map(catalog.capabilities.map((c) => [c.device_id, c]))
    const available = (device: Device) => {
      const cap = capabilities.get(device.id)
      return (
        cap !== undefined &&
        cap.device_version === device.version &&
        cap.identity_id === device.identity_id &&
        identities.get(cap.identity_id) === cap.identity_version
      )
    }
    this.rows = [
      ...catalog.devices.map((d) => ({
        id: d.id,
        kind: 'ssh' as const,
        name: d.name,
        detail: [
          d.host.includes(':') ? '[' + d.host + ']:' + d.port : d.host + ':' + d.port,
          d.group,
          ...d.tags,
        ]
          .filter(Boolean)
          .join(' · '),
        favorite: this.pins.has(d.id),
        recent: connected(d.id),
        available: available(d),
        reviewable: d.identity_id !== null && identities.has(d.identity_id),
      })),
      ...catalog.agents.map((a) => ({
        id: a.device_id,
        kind: 'agent' as const,
        name: a.device_name,
        detail: description(a),
        favorite: this.pins.has(a.device_id),
        recent: false,
        available: false,
        reviewable: false,
      })),
    ]
    const ids = new Set(this.rows.map((item) => item.id))
    check(ids.size === this.rows.length)
    // An absent row on a partial page may be a favorite on another page.
    if (!catalog.agentAfter && !catalog.agentNext)
      this.pins = new Set([...this.pins].filter((id) => ids.has(id)))
    this.recents = this.recents.filter((id) => ids.has(id))
  }
  favorite(owner: string, id: string) {
    check(owner === this.account && this.rows.some((item) => item.id === id), 'wrong-session')
    if (this.pins.has(id)) this.pins.delete(id)
    else this.pins.add(id)
  }
  connected(owner: string, id: string) {
    check(
      owner === this.account &&
        this.rows.some((item) => item.id === id && item.kind === 'ssh' && item.available),
      'wrong-session',
    )
    this.recents = [id, ...this.recents.filter((v) => v !== id)].slice(0, 12)
  }
  list(query = '', filter: 'all' | 'favorite' | 'recent' = 'all'): Row[] {
    const key = query.trim().toLowerCase()
    const items = this.rows
      .filter(
        (r) =>
          (!key || (r.name + ' ' + r.detail).toLowerCase().includes(key)) &&
          (filter === 'all' ||
            (filter === 'favorite' ? this.pins.has(r.id) : this.recents.includes(r.id))),
      )
      .map((r) => ({ ...r, favorite: this.pins.has(r.id), recent: this.recents.includes(r.id) }))
    return items.sort((a, b) =>
      filter === 'recent'
        ? this.recents.indexOf(a.id) - this.recents.indexOf(b.id)
        : Number(b.favorite) - Number(a.favorite) ||
          Number(b.kind === 'agent') - Number(a.kind === 'agent'),
    )
  }
}

function description(a: Agent): string {
  const m = a.metrics
  if (!a.online) return 'Agent · 离线'
  const standby = a.standby === undefined ? '待命未确认' : a.standby ? '待命就绪' : '暂未待命'
  const summary = 'Agent · 在线 · ' + standby
  if (!m) return summary
  const memory = usageBasisPoints(m.memory.available_bytes, m.memory.total_bytes, true) / 100
  const disk = usageBasisPoints(m.root_filesystem.used_bytes, m.root_filesystem.total_bytes) / 100
  return [
    summary,
    m.cpu_busy_bp === undefined
      ? ''
      : 'CPU ' + (m.cpu_busy_bp / 100).toFixed(2).replace(/0$/, '') + '%',
    '内存 ' + memory + '%',
    '磁盘 ' + disk + '%',
  ]
    .filter(Boolean)
    .join(' · ')
}
