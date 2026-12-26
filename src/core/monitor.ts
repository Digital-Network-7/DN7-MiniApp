import type { Agent } from './assets'
import { atMost, count } from './binary'
import { check } from './fault'
import { integer, oneOf, parse, shape, uuid } from './json'

export const periods = ['hour', 'day', 'week'] as const
const windows = { hour: [60, 60], day: [96, 900], week: [168, 3600] } as const
export type Period = (typeof periods)[number]
const time = (value: unknown) => integer(value, 1, 253402300799)
const percent = (value: unknown) => integer(value, 1, 100)
const points = (value: unknown) => integer(value, 0, 10000)
const id = (value: unknown) => {
  const n = count(value)
  check(n !== '0' && atMost(n, '9223372036854775807'))
  return n
}
function bytes(value: unknown) {
  // Totals over many consecutive u64 intervals may exceed a single u64.
  check(typeof value === 'string' && /^(0|[1-9][0-9]{0,23})$/.test(value))
  return value
}
function flag(value: unknown) {
  check(typeof value === 'boolean')
  return value
}

export function policy(value: unknown) {
  const p = shape(value, ['enabled', 'cpu_percent', 'memory_percent', 'disk_percent'])
  return {
    enabled: flag(p.enabled),
    cpu_percent: percent(p.cpu_percent),
    memory_percent: percent(p.memory_percent),
    disk_percent: percent(p.disk_percent),
  }
}
export type Policy = ReturnType<typeof policy>
export const matches = (a: Policy, b: Policy) =>
  a.enabled === b.enabled &&
  a.cpu_percent === b.cpu_percent &&
  a.memory_percent === b.memory_percent &&
  a.disk_percent === b.disk_percent

function measurement(raw: unknown, step: number) {
  if (raw === null) return null
  const p = shape(raw, ['samples', 'cpu_bp', 'memory_bp', 'disk_bp', 'receive_bps', 'send_bps'])
  return {
    samples: integer(p.samples, 1, step / 20),
    cpu: p.cpu_bp === null ? null : points(p.cpu_bp),
    memory: points(p.memory_bp),
    disk: points(p.disk_bp),
    rx: p.receive_bps === null ? null : count(p.receive_bps),
    tx: p.send_bps === null ? null : count(p.send_bps),
  }
}
function readHistory(raw: unknown, period: Period, now: number, sample: number | null) {
  const h = shape(raw, ['period', 'start', 'step', 'points', 'traffic'])
  const [size, step] = windows[period]
  const start = time(h.start)
  check(h.step === step && h.period === period && start + step * size === now + 1)
  check(Array.isArray(h.points) && h.points.length === size)
  const items = h.points.map((point) => measurement(point, step))
  const last = sample === null || sample < start ? -1 : Math.floor((sample - start) / step)
  check(items.every((item, i) => i <= last || item === null))
  check(last < 0 || items[last] != null)
  const traffic = shape(h.traffic, ['seconds', 'received', 'sent'])
  const seconds = integer(traffic.seconds, 0, step * size - 1)
  const received = traffic.received === null ? null : bytes(traffic.received)
  const sent = traffic.sent === null ? null : bytes(traffic.sent)
  check(
    seconds === 0
      ? received === null && sent === null
      : seconds >= 20 && last >= 0 && received !== null && sent !== null,
  )
  return { period, start, step, items, seconds, received, sent }
}
const kinds = ['cpu', 'memory', 'disk', 'offline', 'no_data'] as const
const reasons = ['recovered', 'rules_changed', 'disabled', 'offline', 'revoked'] as const
function episode(raw: unknown, now: number, open: boolean) {
  const a = shape(raw, [
    'id',
    'kind',
    'started_at',
    'ended_at',
    'outcome',
    'threshold_percent',
    'observed_bp',
  ])
  const kind = oneOf(a.kind, kinds)
  const signal = kind === 'offline' || kind === 'no_data'
  const start = time(a.started_at)
  const end = a.ended_at === null ? null : time(a.ended_at)
  const outcome = a.outcome === null ? null : oneOf(a.outcome, reasons)
  const threshold = a.threshold_percent === null ? null : percent(a.threshold_percent)
  const observed = a.observed_bp === null ? null : points(a.observed_bp)
  check(
    start <= now &&
      (open
        ? end === null && outcome === null
        : end !== null && end >= start && end <= now && end >= now - 604800 && outcome !== null),
  )
  check(
    signal
      ? threshold === null && observed === null
      : threshold !== null && observed !== null && observed >= threshold * 100,
  )
  check((outcome !== 'offline' || kind === 'no_data') && (!signal || outcome !== 'rules_changed'))
  return { id: id(a.id), kind, start, end, outcome, threshold, observed }
}
export type Episode = ReturnType<typeof episode>
function alerts(value: unknown, now: number, before: string | null) {
  const a = shape(value, ['active', 'recent', 'next'])
  const seen = new Set<string>()
  function group(raw: unknown, open: boolean) {
    check(Array.isArray(raw) && raw.length <= (open ? 4 : 20))
    let last = open ? null : before
    return raw.map((entry) => {
      const item = episode(entry, now, open)
      check(!seen.has(item.id) && (last === null || !atMost(last, item.id)))
      seen.add(item.id)
      last = item.id
      return item
    })
  }
  const active = group(a.active, true)
  const recent = group(a.recent, false)
  const distinct = new Set(active.map((e) => e.kind))
  check(distinct.size === active.length && !(distinct.has('offline') && distinct.has('no_data')))
  const next = a.next === null ? null : id(a.next)
  check(!next || (recent.length === 20 && next === recent[19]?.id))
  return { active, recent, next }
}

export function suffix(period: Period, before: string | null) {
  return '?period=' + oneOf(period, periods) + (before === null ? '' : '&before=' + id(before))
}

export function report(raw: string, agent: Agent, period: Period, before: string | null) {
  const data = shape(parse(raw, 65536), [
    'agent_id',
    'device_id',
    'revision',
    'policy',
    'online',
    'capable',
    'observed_at',
    'last_heartbeat_at',
    'last_sample_at',
    'history',
    'alerts',
  ])
  check(
    uuid(data.agent_id) === agent.agent_id && uuid(data.device_id) === agent.device_id,
    'conflict',
  )
  const revision = integer(data.revision, 1)
  const rule = policy(data.policy)
  const now = time(data.observed_at)
  const heartbeat = data.last_heartbeat_at === null ? null : time(data.last_heartbeat_at)
  const sample = data.last_sample_at === null ? null : time(data.last_sample_at)
  const online = flag(data.online)
  const capable = flag(data.capable)
  check((!capable || online) && (heartbeat === null || heartbeat <= now))
  check(sample === null || (heartbeat !== null && sample <= heartbeat))
  const history = readHistory(data.history, period, now, sample)
  const events = alerts(data.alerts, now, before)
  check(rule.enabled || !events.active.length)
  check(revision > 1 || (!rule.enabled && heartbeat === null && !events.recent.length))
  return { revision, rule, online, capable, now, heartbeat, sample, history, events }
}
export type Report = ReturnType<typeof report>

export interface MonitorControl {
  name: string
  load(period: Period, before: string | null): Promise<Report>
  save(previous: Report, rule: Policy, confirm: true): Promise<Report>
}
