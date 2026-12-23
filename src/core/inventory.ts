import { address } from './address'
import { device, identity, type Catalog, type Device, type Identity } from './assets'
import { check, Fault, problem } from './fault'
import { parse, shape, uuid } from './json'

export type Resource = 'devices' | 'identities'
export type Review =
  | { readonly resource: 'devices'; readonly record: Readonly<Device> }
  | { readonly resource: 'identities'; readonly record: Readonly<Identity> }

interface Port {
  current(): void
  verify(): Promise<void>
  read(path: string): Promise<string>
  replace(path: string, revision: number, body: string): Promise<string>
  close(): void
}

function pageEntry(d: Device) {
  Object.freeze(d.tags)
  return Object.freeze(d)
}

function canonicalHost(id: string, version: number, value: unknown) {
  const fields = shape(value, ['name', 'host', 'port', 'group', 'tags', 'identity_id'])
  const item = device({ ...fields, id, version })
  item.host = address(item.host)
  item.name = item.name.trim()
  item.group = item.group.trim()
  item.tags = item.tags.map((s) => s.trim())
  check(item.name && item.tags.every(Boolean) && new Set(item.tags).size === item.tags.length)
  return pageEntry(item)
}
function canonicalIdentity(id: string, version: number, value: unknown) {
  const fields = shape(value, ['name', 'username', 'kind'])
  const item = identity({ ...fields, id, version })
  item.name = item.name.trim()
  check(item.name && !/\s/.test(item.username))
  return Object.freeze(item)
}
function payload(item: Review['record']) {
  const { id, version, ...fields } = item
  return JSON.stringify(fields)
}
function matches(a: Review['record'], b: Review['record']) {
  return a.id === b.id && a.version === b.version && payload(a) === payload(b)
}
function path(change: Review) {
  return '/' + change.resource + '/' + change.record.id
}
function decoded(change: Review, raw: string) {
  const input = parse(raw)
  return change.resource === 'devices' ? device(input) : identity(input)
}

// The editor has exclusive use of one catalog generation. Its immutable
// snapshots contain SSH descriptors only. No password or key input is accepted.
export class Inventory {
  private readonly hosts = new Map<string, Readonly<Device>>()
  private readonly entries = new Map<string, Readonly<Identity>>()
  private readonly counts = new Map<string, number>()
  private review: Review | undefined
  private state: 'draft' | 'busy' | 'uncertain' | 'conflict' | 'saved' | 'closed' = 'draft'

  constructor(
    catalog: Pick<Catalog, 'devices' | 'identities'>,
    private readonly port: Port,
  ) {
    for (const item of catalog.identities) this.entries.set(item.id, Object.freeze(identity(item)))
    for (const item of catalog.devices) {
      const d = pageEntry(device(item))
      this.hosts.set(d.id, d)
      if (d.identity_id) this.counts.set(d.identity_id, (this.counts.get(d.identity_id) ?? 0) + 1)
    }
  }

  host(id: string) {
    this.port.current()
    const value = this.hosts.get(uuid(id))
    check(value, 'denied')
    return value
  }
  entry(id: string) {
    this.port.current()
    const value = this.entries.get(uuid(id))
    check(value, 'denied')
    return value
  }
  identities() {
    this.port.current()
    return Array.from(this.entries.values())
  }
  linked(id: string) {
    return this.counts.get(this.entry(id).id) ?? 0
  }
  prepare(resource: Resource, id: string, fields: unknown): Review {
    check(this.state === 'draft', 'closed')
    this.review = undefined
    check(resource === 'devices' || resource === 'identities')
    const previous = resource === 'devices' ? this.host(id) : this.entry(id)
    const next = previous.version + 1
    const change: Review =
      resource === 'devices'
        ? { resource, record: canonicalHost(id, next, fields) }
        : { resource, record: canonicalIdentity(id, next, fields) }
    if (change.resource === 'devices' && change.record.identity_id)
      this.entry(change.record.identity_id)
    check(payload(previous) !== payload(change.record), 'unchanged')
    this.review = Object.freeze(change)
    return this.review
  }
  // A stale reference should be surfaced even if the device itself did not
  // change. The PUT's atomic precondition covers only the edited record.
  private async linkedIdentity(change: Review) {
    if (change.resource !== 'devices' || !change.record.identity_id) return
    const chosen = this.entry(change.record.identity_id)
    const now = identity(parse(await this.port.read('/identities/' + chosen.id)))
    check(matches(chosen, now), 'conflict')
  }
  private async verify() {
    await this.port.verify()
    this.port.current()
  }
  private async finish(change: Review) {
    await this.linkedIdentity(change)
    await this.verify()
    this.state = 'saved'
    this.review = undefined
    return change
  }

  async commit(change: Review) {
    check(this.state === 'draft' && this.review === change, 'closed')
    this.state = 'busy'
    let dispatched = false
    let replied = false
    try {
      await this.verify()
      await this.linkedIdentity(change)
      this.port.current()
      dispatched = true
      const raw = await this.port.replace(
        path(change),
        change.record.version - 1,
        payload(change.record),
      )
      replied = true
      let observed
      try {
        observed = decoded(change, raw)
      } catch {
        throw new Fault('uncertain')
      }
      check(matches(observed, change.record), 'uncertain')
      return await this.finish(change)
    } catch (error) {
      this.port.current()
      const reason = problem(error)
      if (reason === 'wrong-session') throw error
      if (reason === 'conflict' || reason === 'denied') {
        this.state = 'conflict'
        throw new Fault('conflict')
      }
      if (dispatched && (replied || reason !== 'invalid')) {
        this.state = 'uncertain'
        throw new Fault('uncertain')
      }
      this.state = 'draft'
      this.review = undefined
      throw error
    }
  }

  // A lost PUT response never authorizes a second PUT. Only a read of the
  // exact next revision with identical normalized fields confirms the result.
  async reconcile() {
    const change = this.review
    check(this.state === 'uncertain' && change, 'closed')
    this.state = 'busy'
    try {
      await this.verify()
      const current = decoded(change, await this.port.read(path(change)))
      if (current.id === change.record.id && current.version === change.record.version - 1)
        throw new Fault('uncertain')
      check(matches(current, change.record), 'conflict')
      return await this.finish(change)
    } catch (error) {
      this.port.current()
      const reason = problem(error)
      if (reason === 'wrong-session') throw error
      this.state = reason === 'denied' || reason === 'conflict' ? 'conflict' : 'uncertain'
      throw new Fault(this.state)
    }
  }

  close() {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.review = undefined
    this.hosts.clear()
    this.entries.clear()
    this.counts.clear()
    this.port.close()
  }
}
