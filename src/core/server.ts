import {
  agents,
  withRoutes,
  capabilities,
  device,
  identity,
  resolve,
  sessionInfo,
  type Catalog,
  type SessionInfo,
} from './assets'
import {
  address,
  confirmUpdate,
  errorCode,
  readProfile,
  updateBody,
  type NameControl,
} from './account'
import { length } from './binary'
import { check, Fault } from './fault'
import { binding, HostKeys, type ALabels, type History } from './hostkeys'
import { Inventory } from './inventory'
import { membership } from './membership'
import { requestControl, isRequest } from './network-requests'
import {
  matches,
  policy as monitorPolicy,
  report as monitorReport,
  suffix,
  type MonitorControl,
  type Report,
} from './monitor'
import {
  command as networkCommand,
  confirm as confirmNetwork,
  networks,
  type NetworkControl,
} from './networks'
import { snippet, MAX_SNIPPETS, type Shelf, type Snippet } from './snippets'
import { control, type Control } from './transfer/control'
import { targets, type Policy as FilePolicy } from './transfer/wire'
import { parse, shape, uuid } from './json'
import { issued, request, size, status, type Grant, type Policy, type Size } from './wire'

export interface Request {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string
}
export interface Response {
  status: number
  body: string
  etag?: string
  cacheControl?: string
}
export type Http = (request: Request) => Promise<Response>
export type NewId = () => Promise<string>
export interface Authority {
  readonly endpoint: string
  issue(dimensions: Size, active: () => boolean): Promise<Grant>
  revoke(id: string): Promise<void>
}
const BASE = '/api/v1'
const SESSIONS = '/sessions'
const PAGE = 512 * 1024

class TransportLoss extends Fault {
  constructor() {
    super('unavailable')
  }
}

async function pages<T extends { id: string }>(
  load: (cursor: string) => Promise<string>,
  read: (value: unknown) => T,
  limit = Infinity,
) {
  const items: T[] = []
  let cursor = ''
  let total = 0
  for (;;) {
    const raw = await load(cursor)
    total += length(raw)
    check(total <= 8 * 1024 * 1024, 'overloaded')
    const page = shape(parse(raw, PAGE), ['items', 'next_cursor'])
    check(Array.isArray(page.items) && page.items.length <= 100)
    let last = cursor
    for (const raw of page.items) {
      const item = read(raw)
      check(item.id > last && items.length < limit)
      last = item.id
      items.push(item)
    }
    if (page.next_cursor === null) return items
    cursor = uuid(page.next_cursor)
    check(page.items.length === 100 && cursor === last && items.length < limit)
  }
}

interface Scope {
  stamp: number
  session: SessionInfo
  catalog: Catalog
  editing?: boolean
}

// The injected transport owns one authenticated account. Neither cookies nor
// CSRF values are exposed in the view model or copied into Relay traffic.
export class Server {
  private stamp = 0
  private owner = ''
  private readonly observations = new Map<string, History>()
  private readonly fileTasks = new Set<() => void>()
  private scope: Scope | undefined
  private navigationSession: SessionInfo | undefined

  constructor(
    private readonly http: Http,
    private readonly permits: Policy,
    private readonly id: NewId,
    private readonly invalidated: () => void = () => {},
    private readonly idna?: ALabels,
  ) {}

  private finishEdit(stamp: number) {
    if (stamp !== this.stamp) return
    const scope = this.scope
    this.clear()
    // Only the next paged reload may compare the old login. Retire every
    // editor, file task, cached capability and catalog before doing so.
    if (scope?.editing && (scope.catalog.agentAfter || scope.catalog.agentNext))
      this.navigationSession = scope.session
  }

  clear() {
    this.navigationSession = undefined
    this.scope = undefined
    this.stamp++
    const stop = [...this.fileTasks]
    this.fileTasks.clear()
    for (const cancel of stop) {
      try {
        cancel()
      } catch {
        /* Continue closing the other scoped tasks. */
      }
    }
  }
  private current(stamp: number) {
    check(stamp === this.stamp, 'wrong-session')
  }

  private async exchange(
    stamp: number,
    path: string,
    method: Request['method'] = 'GET',
    body?: string,
    extra: Record<string, string> = {},
  ): Promise<Response> {
    this.current(stamp)
    const headers: Record<string, string> = { Accept: 'application/json', ...extra }
    if (method !== 'GET') {
      check(this.scope?.stamp === stamp, 'wrong-session')
      headers['X-CSRF-Token'] = this.scope.session.csrf
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let result: Response
    try {
      result = await this.http({
        method,
        path: BASE + path,
        headers,
        ...(body === undefined ? {} : { body }),
      })
    } catch (error) {
      this.current(stamp)
      if (method === 'PUT') throw new Fault('uncertain')
      if (error instanceof Fault) throw error
      throw new TransportLoss()
    }
    this.current(stamp)
    if (
      result.status === 401 ||
      ((method === 'PUT' || path.startsWith('/host-keys/')) &&
        result.status === 403 &&
        !(path === '/account/name' && errorCode(result) === 'current_password_invalid') &&
        !(isRequest(path) && errorCode(result) === 'network_region'))
    ) {
      this.clear()
      this.invalidated()
      throw new Fault('wrong-session')
    }
    return result
  }

  private async call(
    stamp: number,
    path: string,
    expected: number,
    method: Request['method'] = 'GET',
    body?: string,
    extra: Record<string, string> = {},
  ): Promise<string> {
    const result = await this.exchange(stamp, path, method, body, extra)
    this.current(stamp)
    if (method === 'PUT') {
      if (result.status === 400) throw new Fault('invalid')
      if ([404, 409, 412, 428].includes(result.status)) throw new Fault('conflict')
      check(
        result.status === expected && typeof result.body === 'string' && result.body.length <= PAGE,
        'uncertain',
      )
      return result.body
    }
    if ([403, 404, 409].includes(result.status)) throw new Fault('denied')
    if (result.status !== expected) throw new Fault('unavailable')
    check(typeof result.body === 'string' && result.body.length <= PAGE)
    return result.body
  }

  async load(after = '', navigating = false): Promise<Catalog> {
    const previous = this.scope?.session ?? this.navigationSession
    this.clear()
    const stamp = this.stamp
    const readSession = async () => sessionInfo(parse(await this.call(stamp, '/auth/me', 200)))
    const start = await readSession()
    if (after || navigating)
      check(
        previous && start.account.id === previous.account.id && start.csrf === previous.csrf,
        'wrong-session',
      )
    const suffix = after ? '?after=' + uuid(after) : ''
    const get = (path: string) => (cursor: string) =>
      this.call(stamp, path + (cursor ? '?after=' + uuid(cursor) : ''), 200)
    const [devices, identities, rawCapabilities, rawAgents] = await Promise.all([
      pages(get('/devices'), device),
      pages(get('/identities'), identity),
      this.call(stamp, SESSIONS + '/capabilities', 200),
      this.call(stamp, '/agent/devices' + suffix, 200),
    ])
    const hints = capabilities(parse(rawCapabilities, PAGE)).filter((c) => this.permits(c.relay_url))
    const reported = agents(parse(rawAgents, PAGE), after)
    if (reported.enabled && reported.items.some((item) => item.online)) {
      try {
        const raw = await this.call(stamp, '/agent/routes' + suffix, 200)
        reported.items = withRoutes(reported.items, parse(raw, PAGE), after)
      } catch (error) {
        // Older authorities and malformed optional snapshots leave readiness
        // unknown. An authentication change always invalidates the whole view.
        this.current(stamp)
        if (!(error instanceof Fault) || error.problem === 'wrong-session') throw error
      }
    }
    const end = await readSession()
    this.current(stamp)
    check(start.account.id === end.account.id && start.csrf === end.csrf, 'wrong-session')
    const catalog: Catalog = {
      account: end.account,
      devices,
      identities,
      capabilities: hints,
      agents: reported.items,
      agentEnabled: reported.enabled,
      ...(after ? { agentAfter: after } : {}),
      ...(reported.next_cursor ? { agentNext: reported.next_cursor } : {}),
    }
    if (this.owner !== end.account.id) {
      this.observations.clear()
      this.owner = end.account.id
    }
    this.scope = { stamp, session: end, catalog }
    return catalog
  }

  private keys(scope: Scope, deviceId: string) {
    this.current(scope.stamp)
    const device = binding(scope.catalog, deviceId)
    const path = '/host-keys/' + device.device_id
    return new HostKeys(
      device,
      this.observations,
      {
        current: () => this.current(scope.stamp),
        verify: async () => {
          await this.verifyLogin(scope)
        },
        read: () => this.exchange(scope.stamp, path),
        write: (version, body) => {
          check(scope.editing, 'closed')
          return this.exchange(scope.stamp, path, 'PUT', body, { 'If-Match': '"' + version + '"' })
        },
        close: () => this.finishEdit(scope.stamp),
      },
      this.idna,
    )
  }

  hostKeys(deviceId: string) {
    const before = this.scope
    check(before, 'wrong-session')
    check(!before.editing, 'closed')
    binding(before.catalog, deviceId)
    this.clear()
    this.scope = { ...before, stamp: this.stamp, editing: true }
    return this.keys(this.scope, deviceId)
  }

  // Rotate the local generation on entry. A cached connection capability
  // cannot survive an edit, a failed confirmation or a lost write response.
  inventory() {
    const before = this.scope
    check(before, 'wrong-session')
    check(!before.editing, 'closed')
    this.clear()
    const stamp = this.stamp
    this.scope = { ...before, stamp, editing: true }
    return new Inventory(before.catalog, {
      current: () => this.current(stamp),
      verify: async () => {
        this.current(stamp)
        const scope = this.scope
        check(scope?.editing, 'wrong-session')
        await this.verifyLogin(scope)
      },
      read: (path) => this.call(stamp, path, 200),
      replace: (path, revision, body) =>
        this.call(stamp, path, 200, 'PUT', body, { 'If-Match': '"' + revision + '"' }),
      close: () => this.finishEdit(stamp),
    })
  }

  names(): NameControl {
    const scope = this.scope
    check(scope && !scope.editing, 'wrong-session')
    const read = async () => {
      const raw = await this.exchange(scope.stamp, '/account/name')
      const profile = readProfile(raw)
      const active = await this.verifyLogin(scope)
      this.current(scope.stamp)
      check(address(profile.name) === active.account.email, 'conflict')
      return profile
    }
    return {
      load: read,
      change: async (prior, change, secret) => {
        const body = updateBody(prior, change, secret)
        const before = await this.verifyLogin(scope)
        check(before.account.email === address(prior.name), 'conflict')
        const raw = await this.exchange(scope.stamp, '/account/name', 'PUT', body, {
          'If-Match': '"' + prior.revision + '"',
        })
        this.current(scope.stamp)
        if (raw.status === 412 && errorCode(raw) === 'name_year_changed') throw new Fault('name-year')
        if ([409, 412].includes(raw.status)) throw new Fault('conflict')
        if (raw.status === 429) throw new Fault('overloaded')
        if (raw.status === 403 && errorCode(raw) === 'current_password_invalid')
          throw new Fault('denied')
        if (raw.status === 400) throw new Fault('invalid')
        check(raw.status === 200 && raw.cacheControl === 'no-store', 'uncertain')
        let next
        try {
          next = confirmUpdate(prior, change, parse(raw.body, 4096))
        } catch {
          throw new Fault('uncertain')
        }
        const active = await this.verifyLogin(scope)
        this.current(scope.stamp)
        check(active.account.email === address(next.name), 'uncertain')
        return next
      },
    }
  }

  monitoring(device: string): MonitorControl {
    const scope = this.scope
    check(scope && !scope.editing, 'wrong-session')
    const agent = scope.catalog.agents.find((a) => a.device_id === uuid(device))
    check(agent && !scope.catalog.devices.some((d) => d.id === device), 'denied')
    const binding = { ...agent }
    const path = '/agent/monitoring/' + uuid(binding.agent_id)
    let pending = false
    let latest: Report | undefined
    const begin = () => {
      this.current(scope.stamp)
      check(!pending, 'closed')
      pending = true
      latest = undefined
    }
    const read = async (
      reply: Response,
      period: Parameters<MonitorControl['load']>[0],
      before: string | null,
    ) => {
      if ([403, 404].includes(reply.status)) throw new Fault('denied')
      if (reply.status === 429) throw new Fault('overloaded')
      check(reply.status === 200 && reply.cacheControl === 'no-store', 'unavailable')
      const data = monitorReport(reply.body, binding, period, before)
      await this.verifyLogin(scope)
      this.current(scope.stamp)
      // The UI receives this same snapshot. Keep authorization fields immutable.
      Object.freeze(data.rule)
      Object.freeze(data.events)
      return Object.freeze(data)
    }
    return {
      name: binding.device_name,
      load: async (period, before) => {
        if (before !== null)
          check(
            latest && latest.events.next === before && latest.history.period === period,
            'conflict',
          )
        const query = suffix(period, before)
        begin()
        try {
          latest = await read(await this.exchange(scope.stamp, path + query), period, before)
          return latest
        } finally {
          pending = false
        }
      },
      save: async (previous, update, confirm) => {
        this.current(scope.stamp)
        check(!!latest && latest === previous && confirm === true, 'conflict')
        const next = monitorPolicy(update)
        check(!matches(previous.rule, next), 'unchanged')
        check(previous.rule.enabled || (next.enabled && previous.capable), 'denied')
        begin()
        try {
          await this.verifyLogin(scope)
          this.current(scope.stamp)
          let reply: Response
          try {
            reply = await this.exchange(
              scope.stamp,
              path,
              'PUT',
              JSON.stringify({ ...next, confirm }),
              {
                'If-Match': '"' + previous.revision + '"',
              },
            )
          } catch {
            this.current(scope.stamp)
            throw new Fault('uncertain')
          }
          if ([404, 409, 412, 428].includes(reply.status)) throw new Fault('conflict')
          if (reply.status === 429) throw new Fault('overloaded')
          try {
            const after = await read(reply, 'hour', null)
            check(
              after.revision === previous.revision + 1 &&
                after.now >= previous.now &&
                matches(after.rule, next),
            )
            latest = after
            return after
          } catch {
            this.current(scope.stamp)
            throw new Fault('uncertain')
          }
        } finally {
          pending = false
        }
      },
    }
  }

  networks(): NetworkControl {
    const scope = this.scope
    check(scope && !scope.editing, 'wrong-session')
    const read = async (reply: Response) => {
      check(reply.status === 200 && reply.cacheControl === 'no-store', 'unavailable')
      const snapshot = networks(reply.body)
      const active = await this.verifyLogin(scope)
      this.current(scope.stamp)
      check(active.account.plan === snapshot.plan, 'conflict')
      return snapshot
    }
    return {
      requests: requestControl({
        current: () => this.current(scope.stamp),
        get: (path) => this.exchange(scope.stamp, path),
        put: (path, body, revision) =>
          this.exchange(scope.stamp, path, 'PUT', body, { 'If-Match': '"' + revision + '"' }),
        verify: async (plan) => {
          const login = await this.verifyLogin(scope)
          check(login.account.plan === plan, 'conflict')
        },
      }),
      load: async () => read(await this.exchange(scope.stamp, '/networks')),
      update: async (before, edit) => {
        const cmd = networkCommand(before, edit)
        const current = await this.verifyLogin(scope)
        check(current.account.plan === before.plan, 'conflict')
        let reply
        try {
          reply = await this.exchange(scope.stamp, cmd.path, cmd.method, cmd.body, {
            'If-Match': '"' + before.revision + '"',
          })
        } catch {
          this.current(scope.stamp)
          throw new Fault('uncertain')
        }
        this.current(scope.stamp)
        if (reply.status === 403 && errorCode(reply) === 'csrf_invalid') {
          this.clear()
          this.invalidated()
          throw new Fault('wrong-session')
        }
        if (reply.status === 409 && errorCode(reply) === 'network_name_taken')
          throw new Fault('duplicate')
        if ([403, 404, 409, 412, 428].includes(reply.status)) throw new Fault('conflict')
        if (reply.status === 429) throw new Fault('overloaded')
        try {
          const after = await read(reply)
          this.current(scope.stamp)
          confirmNetwork(before, edit, after)
          return after
        } catch {
          this.current(scope.stamp)
          throw new Fault('uncertain')
        }
      },
    }
  }

  async membership() {
    const scope = this.scope
    check(scope, 'wrong-session')
    check(!scope.editing, 'closed')
    const raw = await this.call(scope.stamp, '/account/membership', 200)
    const data = membership(parse(raw, 16 * 1024))
    const end = await this.verifyLogin(scope)
    this.current(scope.stamp)
    check(data.plan === end.account.plan)
    return data
  }

  private async verifyLogin(scope: Scope) {
    const end = sessionInfo(parse(await this.call(scope.stamp, '/auth/me', 200)))
    this.current(scope.stamp)
    if (scope.session.account.id !== end.account.id || scope.session.csrf !== end.csrf) {
      this.clear()
      this.invalidated()
      throw new Fault('wrong-session')
    }
    return end
  }

  async snippets(deviceId: string): Promise<Shelf> {
    const scope = this.scope
    check(scope, 'wrong-session')
    check(!scope.editing, 'closed')
    const cap = resolve(scope.catalog, uuid(deviceId))
    check(cap && this.permits(cap.relay_url), 'denied')
    const device = scope.catalog.devices.find((item) => item.id === deviceId)
    const identity = scope.catalog.identities.find((item) => item.id === cap.identity_id)
    check(device && identity, 'denied')
    const host = device.host.includes(':') ? '[' + device.host + ']' : device.host
    const destination = Object.freeze({
      device: device.name,
      address: host + ':' + device.port,
      identity: identity.name,
    })
    const get = (suffix: string) => this.call(scope.stamp, '/snippets' + suffix, 200)
    const items = Object.freeze(
      await pages((cursor) => get(cursor ? '?after=' + uuid(cursor) : ''), snippet, MAX_SNIPPETS),
    )
    await this.verifyLogin(scope)
    this.current(scope.stamp)
    return Object.freeze({
      destination,
      items,
      confirm: async (item: Snippet) => {
        check(items.includes(item), 'denied')
        const fresh = snippet(parse(await get('/' + item.id)))
        await this.verifyLogin(scope)
        this.current(scope.stamp)
        check(this.permits(cap.relay_url), 'denied')
        check(
          fresh.id === item.id &&
            fresh.version === item.version &&
            fresh.name === item.name &&
            fresh.command === item.command,
          'expired',
        )
        return fresh.command
      },
    })
  }

  async files(policy: FilePolicy): Promise<Control> {
    const scope = this.scope
    check(scope, 'wrong-session')
    check(!scope.editing, 'closed')
    const base = '/transfers'
    const raw = await this.call(scope.stamp, base + '/capabilities', 200)
    const links = targets(raw, scope.catalog, policy)
    await this.verifyLogin(scope)
    const current = () => this.current(scope.stamp)
    current()
    return control(
      links,
      policy,
      (suffix, expected, method, body, key) =>
        this.call(
          scope.stamp,
          base + suffix,
          expected,
          method,
          body,
          key ? { 'Idempotency-Key': key } : {},
        ),
      current,
      (stop) => {
        current()
        this.fileTasks.add(stop)
        return () => {
          this.fileTasks.delete(stop)
        }
      },
      this.id,
      (deviceId) => this.keys(scope, deviceId).authorize(),
    )
  }

  authority(deviceId: string): Authority {
    const scope = this.scope
    check(scope, 'wrong-session')
    check(!scope.editing, 'closed')
    const cap = resolve(scope.catalog, uuid(deviceId))
    check(cap && this.permits(cap.relay_url), 'denied')
    const endpoint = cap.relay_url
    const { device_id, identity_id } = cap
    const revoke = async (id: string) => {
      await this.call(scope.stamp, SESSIONS + '/' + uuid(id), 204, 'DELETE')
    }
    return {
      endpoint,
      revoke,
      issue: async (dimensions, active) => {
        check(active(), 'closed')
        const eligible = await this.keys(scope, device_id).authorize()
        this.current(scope.stamp)
        check(active(), 'closed')
        const key = uuid(await this.id())
        const body = JSON.stringify(
          request(
            JSON.stringify({
              device_id,
              identity_id,
              purpose: 'terminal',
              terminal: size(dimensions),
            }),
          ),
        )
        const send = (suffix: string, expected: number, replace = false) => {
          check(active(), 'closed')
          this.current(scope.stamp)
          eligible()
          return this.call(scope.stamp, SESSIONS + suffix, expected, 'POST', body, {
            'Idempotency-Key': key,
            ...(replace ? { 'X-Ticket-Generation': '1' } : {}),
          })
        }
        let raw: string
        let previous: string | undefined
        try {
          raw = await send('', 201)
        } catch (error) {
          if (!(error instanceof TransportLoss)) throw error
          // Never issue another creation after an uncertain result. Only an
          // unredeemed first ticket on the same operation can be replaced.
          try {
            const operation = status(await send('/status', 200))
            check(operation.state === 'issued' && operation.generation === '1', 'uncertain')
            previous = operation.session_id
            raw = await send('/replace', 200, true)
          } catch {
            if (previous) void revoke(previous).catch(() => {})
            throw new Fault('uncertain')
          }
        }
        const grant = issued(raw, this.permits, (id) => {
          void revoke(previous ?? id).catch(() => {})
        })
        try {
          check(active(), 'closed')
          eligible()
          check(
            grant.relay_url === endpoint && (!previous || grant.session_id === previous),
            'unapproved',
          )
          return grant
        } catch (error) {
          void revoke(previous ?? grant.session_id).catch(() => {})
          throw error
        }
      },
    }
  }
}
