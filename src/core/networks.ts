import type { RequestControl } from './network-requests'
import { check } from './fault'
import { shape, uuid, text, oneOf, integer, parse } from './json'

const states = ['eligible', 'frozen_region', 'frozen_limit'] as const
const regions = ['mainland', 'overseas'] as const
const plans = ['free', 'pro', 'ultra'] as const
const quotas = { free: 1, pro: 2, ultra: 5 }
type Tier = (typeof plans)[number]
export type Region = (typeof regions)[number]
export type Eligibility = (typeof states)[number]
export type Edit =
  | { kind: 'create'; name: string; region: Region }
  | { kind: 'remove'; id: string }
  | { kind: 'order'; ids: string[] }

export function networkName(value: unknown) {
  const input = text(value, 96)
  check(!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(input))
  return text(input.trim(), 48)
}
const time = (n: unknown) => integer(n, 1, 253402300799)
function readNetwork(raw: unknown) {
  const row = shape(raw, [
    'id',
    'name',
    'region',
    'created_at',
    'revision',
    'keep_rank',
    'state',
    'on_expiry',
  ])
  const name = networkName(row.name)
  check(row.name === name)
  return {
    id: uuid(row.id),
    name,
    region: oneOf(row.region, regions),
    created: time(row.created_at),
    revision: integer(row.revision, 1),
    rank: row.keep_rank === null ? null : integer(row.keep_rank, 1),
    state: oneOf(row.state, states),
    expiry: row.on_expiry === null ? null : oneOf(row.on_expiry, states),
  }
}
export type Network = ReturnType<typeof readNetwork>
export function preferences(items: Network[]) {
  return items
    .filter((item) => item.rank !== null)
    .sort((a, b) => a.rank! - b.rank!)
    .map((item) => item.id)
}
export function sorted(items: Network[], ids: string[]) {
  const order = new Map(ids.map((id, pos) => [id, pos]))
  return items
    .slice()
    .sort((a, b) => (order.get(a.id) ?? ids.length) - (order.get(b.id) ?? ids.length))
}
export function project(tier: Tier, items: Network[], ids: string[]) {
  const result = new Map<string, Eligibility>()
  let slots = quotas[tier]
  for (const item of sorted(items, ids)) {
    if (tier === 'free' && item.region === 'overseas') result.set(item.id, 'frozen_region')
    else if (!slots) result.set(item.id, 'frozen_limit')
    else {
      result.set(item.id, 'eligible')
      slots--
    }
  }
  return result
}

export function networks(raw: string) {
  const data = shape(parse(raw, 16 * 1024), [
    'revision',
    'plan',
    'limit',
    'remaining',
    'ends_at',
    'notice_days',
    'observed_at',
    'items',
    'forwarding',
  ])
  const plan = oneOf(data.plan, plans),
    revision = integer(data.revision, 1),
    limit = integer(data.limit, 1),
    remaining = integer(data.remaining)
  const observed = time(data.observed_at),
    end = data.ends_at === null ? null : time(data.ends_at)
  const notice = data.notice_days === null ? null : integer(data.notice_days, 1, 7)
  check(
    data.forwarding === false &&
      limit === quotas[plan] &&
      (end === null ? plan === 'free' : plan !== 'free' && end > observed),
  )
  check(Array.isArray(data.items))
  const items = data.items.map(readNetwork)
  const records = new Map(items.map((item) => [item.id, item]))
  const order = preferences(items)
  check(records.size === items.length && order.every((id, i) => records.get(id)?.rank === i + 1))
  const now = project(plan, items, order),
    after = project('free', items, order)
  let active = 0,
    affected = false
  for (const item of items) {
    check(
      item.revision <= revision &&
        item.created <= observed &&
        item.state === now.get(item.id) &&
        item.expiry === (end ? after.get(item.id) : null),
    )
    if (item.state === 'eligible') {
      active++
      if (item.expiry && item.expiry !== 'eligible') affected = true
    }
  }
  check(remaining === limit - active)
  if (notice) check([1, 3, 7].includes(notice) && affected && end && end - observed <= notice * 86400)
  return { plan, revision, limit, remaining, observed, end, notice, items }
}
export type Snapshot = ReturnType<typeof networks>
export interface NetworkControl {
  readonly requests: RequestControl
  load(): Promise<Snapshot>
  update(before: Snapshot, edit: Edit): Promise<Snapshot>
}

export function command(data: Snapshot, edit: Edit) {
  const ids = new Set(data.items.map((row) => row.id))
  switch (edit.kind) {
    case 'create': {
      const region = oneOf(edit.region, regions)
      check(data.remaining > 0 && (data.plan !== 'free' || region === 'mainland'))
      return {
        path: '/networks',
        method: 'POST' as const,
        body: JSON.stringify({ name: networkName(edit.name), region }),
      }
    }
    case 'remove':
      check(ids.has(uuid(edit.id)))
      return { path: '/networks/' + edit.id, method: 'DELETE' as const, body: undefined }
    case 'order':
      check(edit.ids.every((id) => ids.delete(uuid(id))))
      return {
        path: '/networks/order',
        method: 'PUT' as const,
        body: JSON.stringify({ network_ids: edit.ids }),
      }
  }
}

// Match the precise authorized change, not just a well-shaped response.
export function confirm(before: Snapshot, edit: Edit, after: Snapshot) {
  check(
    after.plan === before.plan &&
      after.end === before.end &&
      after.revision === before.revision + 1 &&
      after.observed >= before.observed,
  )
  const kept = before.items.filter((row) => edit.kind !== 'remove' || row.id !== edit.id)
  const order = edit.kind === 'order' ? edit.ids : preferences(kept)
  check(after.items.length === kept.length + Number(edit.kind === 'create'))
  check(order.join() === preferences(after.items).join())
  check(
    kept.every((row, index) => {
      const other = after.items[index]
      return (
        other &&
        row.id === other.id &&
        row.region === other.region &&
        row.name === other.name &&
        row.created === other.created &&
        other.revision === row.revision + Number(other.state !== row.state)
      )
    }),
  )
  if (edit.kind === 'create') {
    const added = after.items[after.items.length - 1]!
    check(
      added.name === networkName(edit.name) &&
        added.region === edit.region &&
        added.created === after.observed &&
        added.state === 'eligible' &&
        added.revision === 1,
    )
  }
}
