import type { Catalog } from '../assets'
import { count, length } from '../binary'
import { check } from '../fault'
import { integer, oneOf, parse, shape, text, timestamp, uuid } from '../json'

export const MAX_LIST = 256 * 1024
export const MAX_CHUNK = 64 * 1024
const actions = ['list', 'download', 'upload'] as const
export type Operation = (typeof actions)[number]
const phases = [
  'pending',
  'streaming',
  'committing',
  'uncertain',
  'cancelled',
  'failed',
  'succeeded',
] as const
type Phase = (typeof phases)[number]

// Keep host validation at a trusted port. The runtime needs neither a URL
// parser nor a Unicode DNS table. permits is a separate positive allowlist.
export interface Policy {
  readonly canonical: (origin: string) => boolean
  readonly permits: (origin: string) => boolean
}

export function component(value: unknown) {
  const part = text(value, 255)
  check(length(part) <= 255 && part !== '.' && part !== '..' && !part.startsWith('.dn7-upload-'))
  check(!/[\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufeff]/.test(part))
  return part
}
export function path(value: unknown, root = false) {
  const name = text(value, 1024, root ? 0 : 1)
  if (name) {
    const parts = name.split('/')
    check(length(name) <= 1024 && parts.length <= 32)
    for (const part of parts) component(part)
  }
  return name
}
export function append(directory: string, name: string) {
  const parent = path(directory, true)
  return path((parent ? parent + '/' : '') + component(name))
}

type Identity = { readonly device_id: string; readonly identity_id: string }
export type Create = Identity & { readonly path: string } & (
    | { readonly operation: 'list' | 'download' }
    | { readonly operation: 'upload'; readonly upload_bytes: string }
  )

export function create(raw: string): Create {
  const data = shape(parse(raw), ['device_id', 'identity_id', 'operation', 'path'], ['upload_bytes'])
  const operation = oneOf(data.operation, actions)
  const basic = {
    device_id: uuid(data.device_id),
    identity_id: uuid(data.identity_id),
    path: path(data.path, operation === 'list'),
  }
  if (operation === 'upload')
    return Object.freeze({ ...basic, operation, upload_bytes: count(data.upload_bytes) })
  check(!('upload_bytes' in data))
  return Object.freeze({ ...basic, operation })
}

function origin(value: unknown, policy: Policy) {
  const source = text(value, 267)
  check(/^https:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[1-9][0-9]{0,4})?$/.test(source))
  check(policy.canonical(source))
  return source
}

export function issued(raw: string, policy: Policy) {
  const value = shape(parse(raw), ['transfer_id', 'operation', 'ticket', 'expires_at', 'relay_url'])
  const id = uuid(value.transfer_id)
  const operation = oneOf(value.operation, actions)
  const ticket = text(value.ticket, 49, 49)
  check(/^dn7f1_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(ticket))
  const url = text(value.relay_url, 352)
  const suffix = '/transfer/v1/' + operation + '/' + id
  check(url.endsWith(suffix))
  origin(url.slice(0, -suffix.length), policy)
  return Object.freeze({
    transfer_id: id,
    operation,
    ticket,
    expires_at: timestamp(value.expires_at),
    relay_url: url,
  })
}
export type Issued = ReturnType<typeof issued>

export interface Target extends Identity {
  readonly device_version: number
  readonly identity_version: number
  readonly relay_origin: string
  readonly operations: readonly Operation[]
  readonly max_bytes: string
}

export function targets(raw: string, catalog: Catalog, policy: Policy): readonly Target[] {
  const items = shape(parse(raw, MAX_LIST), ['items']).items
  check(Array.isArray(items))
  const seen = new Set<string>()
  const devices = new Map(catalog.devices.map((d) => [d.id, d]))
  const identities = new Map(catalog.identities.map((i) => [i.id, i]))
  const result: Target[] = []
  for (const item of items) {
    const record = shape(item, [
      'device_id',
      'device_version',
      'identity_id',
      'identity_version',
      'relay_origin',
      'operations',
      'max_bytes',
    ])
    check(
      Array.isArray(record.operations) &&
        record.operations.length > 0 &&
        record.operations.length <= 3,
    )
    const operations = record.operations.map((op) => oneOf(op, actions))
    check(new Set(operations).size === operations.length)
    const target: Target = Object.freeze({
      device_id: uuid(record.device_id),
      identity_id: uuid(record.identity_id),
      device_version: integer(record.device_version, 1),
      identity_version: integer(record.identity_version, 1),
      relay_origin: origin(record.relay_origin, policy),
      max_bytes: count(record.max_bytes),
      operations: Object.freeze(operations),
    })
    check(!seen.has(target.device_id))
    seen.add(target.device_id)
    const device = devices.get(target.device_id)
    const profile = identities.get(target.identity_id)
    if (
      device?.identity_id === target.identity_id &&
      device.version === target.device_version &&
      profile?.version === target.identity_version &&
      policy.permits(target.relay_origin)
    )
      result.push(target)
  }
  return Object.freeze(result)
}

// Inputs are canonical u64 decimal strings. ES2019 has no BigInt.
export function atMost(value: string, limit: string) {
  return value.length === limit.length ? value <= limit : value.length < limit.length
}

export function allowed(request: Create, target: Target, policy: Policy) {
  check(
    request.device_id === target.device_id && request.identity_id === target.identity_id,
    'denied',
  )
  check(
    target.operations.includes(request.operation) && policy.permits(target.relay_origin),
    'denied',
  )
  if (request.operation === 'upload') check(atMost(request.upload_bytes, target.max_bytes), 'denied')
}

export function destination(
  request: Create,
  target: Target,
  policy: Policy,
  grant: Issued,
  now: number,
) {
  allowed(request, target, policy)
  check(
    grant.operation === request.operation &&
      grant.relay_url ===
        target.relay_origin + '/transfer/v1/' + request.operation + '/' + grant.transfer_id,
    'unapproved',
  )
  check(Number.isSafeInteger(now) && now >= 0 && Date.parse(grant.expires_at) > now, 'expired')
}

export type Entry =
  | { readonly kind: 'file'; readonly name: string; readonly bytes: string }
  | { readonly kind: 'directory' | 'link' | 'other'; readonly name: string }

export function listing(raw: string) {
  const data = shape(parse(raw, MAX_LIST), ['transfer_id', 'entries'])
  check(Array.isArray(data.entries) && data.entries.length <= 1024)
  const names = new Set<string>()
  const entries: Entry[] = data.entries.map((item): Entry => {
    const value = shape(item, ['name', 'kind'], ['bytes'])
    const name = component(value.name)
    const kind = oneOf(value.kind, ['file', 'directory', 'link', 'other'] as const)
    check(!names.has(name))
    names.add(name)
    if (kind === 'file') return Object.freeze({ kind, name, bytes: count(value.bytes) })
    check(!('bytes' in value))
    return Object.freeze({ kind, name })
  })
  return Object.freeze({ transfer_id: uuid(data.transfer_id), entries: Object.freeze(entries) })
}

export interface Status {
  readonly transfer_id: string
  readonly operation: Operation
  readonly phase: Phase
  readonly confirmed_bytes: string
  readonly sequence: string
  readonly cleanup_pending: boolean
}

export function status(raw: string): Status {
  const value = shape(parse(raw), [
    'transfer_id',
    'operation',
    'phase',
    'confirmed_bytes',
    'sequence',
    'cleanup_pending',
  ])
  const phase = oneOf(value.phase, phases)
  const operation = oneOf(value.operation, actions)
  const bytes = count(value.confirmed_bytes)
  const seq = count(value.sequence)
  const cleanup = value.cleanup_pending
  check(typeof cleanup === 'boolean')
  if (operation !== 'upload') check(!cleanup && phase !== 'committing' && phase !== 'uncertain')
  if (operation === 'list' || atMost(seq, '1')) check(bytes === '0')
  if (phase === 'pending') check(seq === '0')
  if (seq === '0')
    check(!cleanup && (phase === 'pending' || phase === 'failed' || phase === 'cancelled'))
  if (seq === '1' && phase === 'streaming') check(!cleanup)
  if (phase === 'committing' || phase === 'uncertain' || phase === 'succeeded')
    check(atMost('2', seq))
  if (phase === 'succeeded' && operation === 'upload') check(atMost('3', seq))
  return Object.freeze({
    transfer_id: uuid(value.transfer_id),
    operation,
    phase,
    confirmed_bytes: bytes,
    sequence: seq,
    cleanup_pending: cleanup,
  })
}

export function stopped(record: Status) {
  return (
    record.phase === 'failed' ||
    record.phase === 'succeeded' ||
    record.phase === 'cancelled' ||
    record.phase === 'uncertain'
  )
}

// A lookup may skip intermediate reports. The same sequence can carry an
// interruption but can never add bytes, confirm a commit or erase cleanup.
export function correlate(
  next: Status,
  request: Create,
  id: string | undefined,
  limit: string,
  prior?: Status,
) {
  check(next.operation === request.operation && (id === undefined || next.transfer_id === id))
  check(atMost(next.confirmed_bytes, limit))
  if (request.operation === 'upload') {
    check(atMost(next.confirmed_bytes, request.upload_bytes))
    if (next.phase === 'committing' || next.phase === 'succeeded' || next.phase === 'uncertain')
      check(next.confirmed_bytes === request.upload_bytes)
  }
  if (prior) {
    check(next.transfer_id === prior.transfer_id && prior.operation === next.operation)
    check(
      atMost(prior.sequence, next.sequence) && atMost(prior.confirmed_bytes, next.confirmed_bytes),
    )
    if (prior.sequence === next.sequence) {
      check(prior.confirmed_bytes === next.confirmed_bytes)
      check(
        prior.phase === next.phase ||
          ((prior.phase === 'pending' || prior.phase === 'streaming') &&
            (next.phase === 'failed' || next.phase === 'cancelled')) ||
          (prior.phase === 'committing' && next.phase === 'uncertain'),
      )
      if (prior.phase === next.phase) check(prior.cleanup_pending === next.cleanup_pending)
      else if (prior.cleanup_pending) check(next.cleanup_pending)
    }
    if (prior.phase === 'committing' || prior.phase === 'uncertain') {
      check(
        next.phase === 'failed' ||
          next.phase === 'succeeded' ||
          next.phase === 'uncertain' ||
          (prior.phase === 'committing' &&
            next.phase === 'committing' &&
            next.sequence === prior.sequence),
      )
    } else if (stopped(prior)) {
      check(next.phase === prior.phase && next.sequence === prior.sequence)
    }
  }
  return next
}
