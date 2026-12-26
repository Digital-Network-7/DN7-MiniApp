import { errorCode } from './account'
import { agents, withRoutes, agentName } from './assets'
import { Fault, check } from './fault'
import { integer, oneOf, parse, shape, uuid } from './json'
import type { Snapshot } from './networks'
import type { Response } from './server'

export const REQUEST_BYTES = 64 * 1024
const entries = ['pending', 'acknowledged', 'unassigned'] as const
export interface Candidate {
  device: string
  agent: string
  name: string
}
export interface Entry extends Candidate {
  delivery: (typeof entries)[number]
  requested: number
}
export interface List {
  id: string
  revision: number
  items: Entry[]
  next: string
  paged: boolean
}
export interface RequestControl {
  read(before: Snapshot, id: string, after?: string): Promise<List>
  candidates(before: Snapshot, page: List): Promise<Candidate[]>
  change(before: Snapshot, page: List, target: Candidate, requested: boolean): Promise<number>
}
interface Actions {
  get(path: string): Promise<Response>
  put(path: string, body: string, revision: number): Promise<Response>
  verify(plan: Snapshot['plan']): Promise<void>
  current(): void
}

// Only the new, exact list route can use the larger page size. Only this
// write route can return a plan/region rejection unrelated to the session.
export function isRequest(path: string, cursor = false) {
  const match = /^\/networks\/([0-9a-f-]{36})\/requests(?:\?after=([0-9a-f-]{36}))?$/.exec(path)
  if (!match || (!cursor && match[2] !== undefined)) return false
  try {
    uuid(match[1])
    if (match[2] !== undefined) uuid(match[2])
    return true
  } catch {
    return false
  }
}
function path(id: string, after = '') {
  return '/networks/' + uuid(id) + '/requests' + (after ? '?after=' + uuid(after) : '')
}
function same(a: Candidate, b: Candidate) {
  return a.device === b.device && a.agent === b.agent
}

export function readList(raw: string, id: string, revision: number, after = ''): List {
  const data = shape(parse(raw, REQUEST_BYTES), [
    'network_id',
    'revision',
    'items',
    'next',
    'forwarding',
  ])
  check(uuid(data.network_id) === id && data.forwarding === false)
  check(integer(data.revision, 1) === revision, 'conflict')
  check(Array.isArray(data.items) && data.items.length <= 64)
  let last = after
  const seen = new Set<string>()
  const items = data.items.map((value) => {
    const row = shape(value, ['device_id', 'agent_id', 'device_name', 'delivery', 'requested_at'])
    const device = uuid(row.device_id),
      agent = uuid(row.agent_id)
    const name = agentName(row.device_name)
    check(!seen.has(device) && agent > last)
    seen.add(device)
    last = agent
    return {
      device,
      agent,
      name,
      delivery: oneOf(row.delivery, entries),
      requested: integer(row.requested_at, 1, 253402300799),
    }
  })
  const next = data.next === null ? '' : uuid(data.next)
  check(!next || (items.length === 64 && next === last))
  return { id, revision, items, next, paged: !!(next || after) }
}

// Only a multiple-page picker needs this second, bounded membership check.
// It narrows the live standby set, never authorizes a route or a write.
function freeInstallations(reply: Response, page: List) {
  check(reply.status === 200 && reply.cacheControl === 'no-store', 'unavailable')
  const data = shape(parse(reply.body, 16384), ['network_id', 'revision', 'forwarding', 'items'])
  check(uuid(data.network_id) === page.id && data.forwarding === false)
  check(integer(data.revision, 1) === page.revision, 'conflict')
  check(Array.isArray(data.items) && data.items.length <= 128)
  const free = new Map<string, string>()
  let last = ''
  for (const item of data.items) {
    const fields = shape(item, ['device_id', 'agent_id'])
    const device = uuid(fields.device_id),
      agent = uuid(fields.agent_id)
    check(!free.has(device) && agent > last)
    free.set(device, agent)
    last = agent
  }
  return free
}

function locate(before: Snapshot, id: string, revision: number) {
  const network = before.items.find((row) => row.id === id)
  check(network && before.revision === revision, 'conflict')
  return network
}

export function requestControl(actions: Actions): RequestControl {
  return {
    async read(before, id, after = '') {
      locate(before, id, before.revision)
      const reply = await actions.get(path(id, after))
      check(reply.status === 200 && reply.cacheControl === 'no-store', 'unavailable')
      const list = readList(reply.body, id, before.revision, after)
      await actions.verify(before.plan)
      actions.current()
      return list
    },
    async candidates(before, page) {
      check(locate(before, page.id, page.revision).state === 'eligible', 'conflict')
      const report = await actions.get('/agent/devices')
      check(report.status === 200, 'unavailable')
      let devices = agents(parse(report.body, 512 * 1024))
      const selector = devices.next_cursor ? 'online' : ''
      if (selector) {
        const active = await actions.get('/agent/devices?online=1')
        check(active.status === 200, 'unavailable')
        devices = agents(parse(active.body, 512 * 1024), selector)
      }
      const result: Candidate[] = []
      if (devices.enabled && devices.items.some((row) => row.online)) {
        const reply = await actions.get('/agent/routes' + (selector ? '?online=1' : ''))
        check(reply.status === 200, 'unavailable')
        for (const row of withRoutes(devices.items, parse(reply.body, 512 * 1024), selector)) {
          if (!row.online || !row.standby) continue
          const target = { device: row.device_id, agent: row.agent_id, name: row.device_name }
          if (!page.items.some((other) => same(other, target))) result.push(target)
        }
      }
      const free =
        page.paged && result.length
          ? freeInstallations(await actions.get(path(page.id) + '/candidates'), page)
          : undefined
      await actions.verify(before.plan)
      actions.current()
      return free ? result.filter((row) => free.get(row.device) === row.agent) : result
    },
    async change(before, page, target, requested) {
      const network = locate(before, page.id, page.revision)
      check(typeof requested === 'boolean' && (!requested || network.state === 'eligible'))
      check(page.items.some((row) => same(row, target)) !== requested)
      const body = JSON.stringify({
        device_id: uuid(target.device),
        agent_id: uuid(target.agent),
        requested,
        confirm: true,
      })
      const endpoint = path(page.id)
      await actions.verify(before.plan)
      actions.current()
      const reply = await actions.put(endpoint, body, before.revision)
      actions.current()
      if (reply.status === 403 && errorCode(reply) === 'network_region') throw new Fault('unapproved')
      if ([404, 409, 412, 428].includes(reply.status)) throw new Fault('conflict')
      if (reply.status === 429) throw new Fault('overloaded')
      if (reply.status === 503 && errorCode(reply) === 'relay_unavailable')
        throw new Fault('relay-unavailable')
      try {
        check(reply.status === 200 && reply.cacheControl === 'no-store')
        const updated = shape(parse(reply.body), [
          'device_id',
          'agent_id',
          'network_id',
          'requested',
          'forwarding',
          'revision',
        ])
        check(
          updated.device_id === target.device &&
            updated.agent_id === target.agent &&
            updated.network_id === page.id,
        )
        check(updated.requested === requested && updated.forwarding === false)
        const revision = integer(updated.revision, 1)
        check(revision === before.revision + 1 || (requested && revision === before.revision))
        await actions.verify(before.plan)
        actions.current()
        return revision
      } catch {
        actions.current()
        throw new Fault('uncertain')
      }
    },
  }
}
