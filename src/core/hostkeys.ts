import { address } from './address'
import type { Catalog } from './assets'
import { check, Fault } from './fault'
import { integer, oneOf, parse, shape, text, uuid } from './json'
import type { Response } from './server'

export const MAX_HOST_KEY_BYTES = 4096
export type ALabels = (host: string) => boolean
export type Action = 'confirm' | 'revoke'
export interface Target {
  readonly device_id: string
  readonly device_version: number
  readonly identity_id: string
  readonly identity_version: number
  readonly host: string
  readonly port: number
  readonly algorithm: 'ssh-ed25519'
  readonly fingerprint: string
}
export interface Review {
  readonly version: number
  readonly source: 'operator'
  readonly state: 'pending' | 'changed' | 'trusted' | 'revoked'
  readonly target: Target
  readonly previous: Target | null
}

function target(value: unknown, idna?: ALabels): Target {
  const data = shape(value, [
    'device_id',
    'device_version',
    'identity_id',
    'identity_version',
    'host',
    'port',
    'algorithm',
    'fingerprint',
  ])
  const host = text(data.host, 253)
  check(address(host) === host)
  // No platform URL parser, DNS lookup or silent IDNA conversion.
  if (host.split('.').some((label) => label.startsWith('xn--'))) check(idna?.(host) === true)
  const fingerprint = text(data.fingerprint, 50, 50)
  check(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(fingerprint))
  return Object.freeze({
    device_id: uuid(data.device_id),
    device_version: integer(data.device_version, 1),
    identity_id: uuid(data.identity_id),
    identity_version: integer(data.identity_version, 1),
    host,
    port: integer(data.port, 1, 65535),
    algorithm: oneOf(data.algorithm, ['ssh-ed25519'] as const),
    fingerprint,
  })
}

// Both sides were reconstructed above in canonical field order.
function equal(a: Target | null, b: Target | null) {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function review(raw: string, idna?: ALabels): Review {
  const data = shape(parse(raw, MAX_HOST_KEY_BYTES), [
    'version',
    'source',
    'state',
    'target',
    'previous',
  ])
  const current = target(data.target, idna)
  const state = oneOf(data.state, ['pending', 'changed', 'trusted', 'revoked'] as const)
  const previous = data.previous === null ? null : target(data.previous, idna)
  if (state === 'changed')
    check(previous && previous.device_id === current.device_id && !equal(previous, current))
  else check(previous === null)
  return Object.freeze({
    version: integer(data.version, 1),
    source: oneOf(data.source, ['operator'] as const),
    state,
    target: current,
    previous,
  })
}

export function decision(raw: string, idna?: ALabels) {
  const data = shape(parse(raw, MAX_HOST_KEY_BYTES), ['action', 'target'])
  return Object.freeze({
    action: oneOf(data.action, ['confirm', 'revoke'] as const),
    target: target(data.target, idna),
  })
}

export interface Binding {
  readonly device_id: string
  readonly device_version: number
  readonly identity_id: string
  readonly identity_version: number
  readonly host: string
  readonly port: number
  readonly name: string
  readonly identity: string
}

export function binding(catalog: Catalog, deviceId: string): Binding {
  const host = catalog.devices.find((d) => d.id === uuid(deviceId))
  const identity = catalog.identities.find((i) => i.id === host?.identity_id)
  check(host && identity, 'denied')
  return Object.freeze({
    device_id: host.id,
    device_version: host.version,
    identity_id: identity.id,
    identity_version: identity.version,
    host: host.host,
    port: host.port,
    name: host.name,
    identity: identity.name,
  })
}

function bound(t: Target, device: Binding) {
  check(
    t.device_id === device.device_id &&
      t.device_version === device.device_version &&
      t.identity_id === device.identity_id &&
      t.identity_version === device.identity_version &&
      t.host === device.host &&
      t.port === device.port,
    'conflict',
  )
}

export interface History {
  latest?: Review
  blocked?: 'uncertain' | 'conflict'
}

interface Port {
  current(): void
  verify(): Promise<void>
  read(): Promise<Response>
  write(version: number, body: string): Promise<Response>
  close(): void
}

// History stores the last public observation and a reconciliation barrier only.
// It cannot grant access. A review, GET or PUT never requests a ticket.
export class HostKeys {
  private busy = false
  private displayed: Review | undefined
  constructor(
    readonly device: Binding,
    private readonly history: Map<string, History>,
    private readonly port: Port,
    private readonly idna?: ALabels,
  ) {}

  private checked(response: Response) {
    check(response.status === 200 && response.cacheControl?.trim().toLowerCase() === 'no-store')
    const result = review(response.body, this.idna)
    check(response.etag === '"' + result.version + '"')
    check(result.target.device_id === this.device.device_id, 'conflict')
    return result
  }

  async read(): Promise<Review | null> {
    this.port.current()
    check(!this.busy, 'closed')
    this.busy = true
    this.displayed = undefined
    try {
      await this.port.verify()
      this.port.current()
      const response = await this.port.read()
      this.port.current()
      const id = this.device.device_id
      const prior = this.history.get(id)
      if (response.status === 404) {
        // Invalidate prepared operations even when the new request fails.
        if (prior) this.history.set(id, { ...prior, blocked: 'conflict' })
        const body = shape(parse(response.body, MAX_HOST_KEY_BYTES), ['error'])
        check(shape(body.error, ['code']).code === 'not_found')
        await this.port.verify()
        this.port.current()
        check(!this.history.has(id), 'conflict')
        return null
      }
      check(response.status === 200, 'unavailable')
      let value: Review
      const known = prior?.latest
      try {
        value = this.checked(response)
        if (known) {
          check(
            value.version > known.version ||
              (value.version === known.version &&
                value.state === known.state &&
                equal(value.target, known.target) &&
                equal(value.previous, known.previous)),
            'conflict',
          )
        }
      } catch (error) {
        // A malformed success cannot turn into an optional 404 later.
        this.history.set(id, { ...prior, blocked: 'conflict' })
        throw error
      }
      // A newer, well-formed proposal fences old grants immediately, including
      // when its asset revisions require a fresh catalog. Only the completed
      // login and binding checks can release this barrier.
      const observed: History =
        prior && known?.version === value.version ? prior : { latest: value, blocked: 'conflict' }
      this.history.set(id, observed)
      await this.port.verify()
      this.port.current()
      check(this.history.get(id) === observed, 'conflict')
      bound(value.target, this.device)
      observed.latest = value
      delete observed.blocked
      this.displayed = value
      return value
    } finally {
      this.busy = false
    }
  }

  async authorize() {
    const before = this.history.get(this.device.device_id)
    if (before?.blocked) throw new Fault(before.blocked)
    const active = await this.read()
    this.port.current()
    check(!active || active.state === 'trusted', 'denied')
    // A different profile requires another deliberate action even if trusted.
    check(!before?.latest || before.latest.version === active?.version, 'conflict')
    // A separate operation can discover a newer record while this caller
    // obtains an idempotency key or holds an unconsumed transfer intent.
    return () => {
      this.port.current()
      const now = this.history.get(this.device.device_id)
      check(!now?.blocked && now?.latest?.version === active?.version, 'denied')
    }
  }

  async decide(shown: Review, action: Action): Promise<Review> {
    this.port.current()
    check(!this.busy && shown && shown === this.displayed, 'closed')
    check(action === (shown.state === 'trusted' ? 'revoke' : 'confirm'), 'denied')
    check(shown.version < Number.MAX_SAFE_INTEGER, 'conflict')
    const body = JSON.stringify({ action, target: shown.target })
    decision(body, this.idna)
    this.displayed = undefined
    this.busy = true
    try {
      await this.port.verify()
      this.port.current()
      const observed = this.history.get(this.device.device_id)
      check(observed?.latest === shown && !observed.blocked, 'conflict')
      observed.blocked = 'uncertain'
      const response = await this.port.write(shown.version, body)
      this.port.current()
      if ([404, 409, 412, 428].includes(response.status)) throw new Fault('conflict')
      if (response.status === 400) throw new Fault('invalid')
      try {
        const next = this.checked(response)
        check(
          next.version === shown.version + 1 &&
            equal(shown.target, next.target) &&
            next.state === (action === 'confirm' ? 'trusted' : 'revoked'),
        )
        await this.port.verify()
        this.port.current()
        this.history.set(this.device.device_id, { latest: next })
        return next
      } catch {
        this.port.current()
        throw new Fault('uncertain')
      }
    } finally {
      this.busy = false
    }
  }

  close() {
    this.displayed = undefined
    this.port.close()
  }
}
