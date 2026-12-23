import assert from 'node:assert/strict'
import test from 'node:test'
import { ids, initial, endpoint, grant } from './shared.mjs'
import assets from '../dist/core/assets.js'
import api from '../dist/core/server.js'

import {
  user,
  host,
  identity,
  capability,
  observed,
  standby,
  entitlements,
  saved,
} from './catalog.mjs'
function response(value, status = 200) {
  return { status, body: JSON.stringify(value) }
}
function peer(custom = () => undefined) {
  const calls = []
  let invalidated = 0
  const http = async (request) => {
    calls.push(request)
    const result = custom(request)
    if (result !== undefined) return result
    switch (request.path) {
      case '/api/v1/auth/me':
        return response(user)
      case '/api/v1/devices':
        return response({ items: [host], next_cursor: null })
      case '/api/v1/identities':
        return response({ items: [identity], next_cursor: null })
      case '/api/v1/agent/devices':
        return response({ enabled: true, items: [observed] })
      case '/api/v1/agent/routes':
        return response({ items: [standby] })
      case '/api/v1/account/membership':
        return response(entitlements)
      case '/api/v1/sessions/capabilities':
        return response({ items: [capability] })
      case '/api/v1/sessions':
        return response(grant, 201)
      default:
        if (request.method === 'DELETE') return { status: 204, body: '' }
    }
    throw new Error('unexpected request')
  }
  return {
    client: new api.Server(
      http,
      (url) => url === endpoint,
      async () => ids[8],
      () => invalidated++,
    ),
    calls,
    invalidated: () => invalidated,
  }
}

test('current identity versions and approved endpoints gate terminal availability', async () => {
  const { client, calls } = peer()
  const catalog = await client.load()
  assert.equal(catalog.devices.length, 1)
  assert.equal(catalog.identities.length, 1)
  assert.deepEqual(assets.resolve(catalog, host.id), capability)
  assert.throws(() => client.authority(observed.device_id))
  const auth = client.authority(host.id)
  const issued = await auth.issue(initial, () => true)
  assert.deepEqual(issued, grant)
  assert.equal(calls.at(-1).headers['X-CSRF-Token'], user.csrf_token)
  assert.ok(!JSON.stringify(catalog).includes(user.csrf_token))
  await auth.revoke(issued.session_id)
  assert.equal(calls.at(-1).path, '/api/v1/sessions/' + grant.session_id)
  for (const replacement of [
    { identity_version: 4 },
    { device_version: 5 },
    { relay_url: 'wss://other.invalid/ws/v1/terminal' },
  ]) {
    const test = peer((req) =>
      req.path.endsWith('capabilities')
        ? response({ items: [{ ...capability, ...replacement }] })
        : undefined,
    )
    await test.client.load()
    assert.throws(() => test.client.authority(host.id))
  }
})

test('favorites, recents, search and display never cross an account boundary', async () => {
  const catalog = await peer().client.load()
  const library = new assets.Library()
  library.update(catalog)
  assert.match(library.list('NAS')[0].detail, /CPU 25.0% · 内存 50% · 磁盘 60%/)
  assert.match(library.list('operations')[0].detail, /\[2001:db8::1\]:22/)
  library.favorite(catalog.account.id, host.id)
  library.connected(catalog.account.id, host.id)
  assert.equal(library.list('', 'recent').length, 1)
  assert.equal(library.list('', 'favorite').length, 1)
  const account = { ...catalog.account, id: ids[9] }
  library.update({ ...catalog, account })
  assert.equal(library.list('', 'recent').length, 0)
  assert.equal(library.list('', 'favorite').length, 0)
  assert.throws(() => library.favorite(catalog.account.id, host.id))
  assert.throws(() => library.connected(account.id, observed.device_id))
})

test('counter consistency and offline metrics are enforced without rounding', () => {
  const read = (item) => assets.agents({ enabled: true, items: [item] })
  assert.throws(() => read({ ...observed, online: false }))
  const metrics = { ...observed.metrics }
  for (const invalid of [
    { ...metrics, network: { ...metrics.network, receive_bps: '2' } },
    { ...metrics, cpu_busy_bp: 10001 },
    {
      ...metrics,
      root_filesystem: {
        total_bytes: '18446744073709551615',
        used_bytes: '18446744073709551615',
        available_bytes: '1',
      },
    },
    { ...metrics, memory: { total_bytes: '9007199254740992', available_bytes: '9007199254740993' } },
  ]) {
    assert.throws(() => read({ ...observed, metrics: invalid }))
  }
})
test('a login change, missing page or repeated cursor cannot produce a mixed snapshot', async () => {
  let me = 0
  const changed = peer((r) =>
    r.path.endsWith('/me') && me++ ? response({ ...user, csrf_token: 'b'.repeat(43) }) : undefined,
  )
  await assert.rejects(changed.client.load(), { problem: 'wrong-session' })
  assert.throws(() => changed.client.authority(host.id))
  const denied = peer((r) => (r.path.endsWith('/devices') ? response({}, 401) : undefined))
  await assert.rejects(denied.client.load(), { problem: 'wrong-session' })
  assert.equal(denied.invalidated(), 1)
  const repeated = peer((r) =>
    r.path.startsWith('/api/v1/devices')
      ? response({ items: [host, host], next_cursor: host.id })
      : undefined,
  )
  await assert.rejects(repeated.client.load())
})
test('a lost creation reuses the same account request and key exactly once', async () => {
  const { client, calls } = peer((r) => {
    if (r.path === '/api/v1/sessions') throw new Error('offline')
    if (r.path.endsWith('/status'))
      return response({ session_id: ids[0], state: 'issued', generation: '1' })
    if (r.path.endsWith('/replace')) return response(grant)
  })
  await client.load()
  assert.deepEqual(await client.authority(host.id).issue(initial, () => true), grant)
  const writes = calls.filter((r) => r.method === 'POST')
  assert.equal(writes.length, 3)
  assert.equal(new Set(writes.map((r) => r.headers['Idempotency-Key'])).size, 1)
  assert.equal(new Set(writes.map((r) => r.body)).size, 1)
  assert.equal(writes[2].headers['X-Ticket-Generation'], '1')
  assert.ok(!JSON.stringify(writes).includes(grant.ticket))
})
test('a consumed grant is never replaced, and abandoned late grants are revoked', async () => {
  const first = peer((r) => {
    if (r.path === '/api/v1/sessions') throw new Error('offline')
    if (r.path.endsWith('/status'))
      return response({ session_id: ids[0], state: 'attaching', generation: '1' })
  })
  await first.client.load()
  await assert.rejects(
    first.client.authority(host.id).issue(initial, () => true),
    { problem: 'uncertain' },
  )
  assert.equal(first.calls.filter((r) => r.method === 'POST').length, 2)
  let live = true
  const second = peer((r) => {
    if (r.path === '/api/v1/sessions') live = false
  })
  await second.client.load()
  await assert.rejects(
    second.client.authority(host.id).issue(initial, () => live),
    { problem: 'closed' },
  )
  assert.equal(second.calls.at(-1).method, 'DELETE')
})
test('old authorization cannot send a request after clearing the login', async () => {
  const { client, calls } = peer()
  await client.load()
  const authority = client.authority(host.id)
  client.clear()
  await assert.rejects(
    authority.issue(initial, () => true),
    { problem: 'wrong-session' },
  )
  await assert.rejects(authority.revoke(grant.session_id), { problem: 'wrong-session' })
  assert.equal(calls.filter((r) => r.method !== 'GET').length, 0)
})

test('an unapproved endpoint never receives an attach and the unused grant is released', async () => {
  const { client, calls } = peer((r) =>
    r.path === '/api/v1/sessions'
      ? response({ ...grant, relay_url: 'wss://other.invalid/ws/v1/terminal' }, 201)
      : undefined,
  )
  await client.load()
  await assert.rejects(
    client.authority(host.id).issue(initial, () => true),
    { problem: 'unapproved' },
  )
  assert.equal(calls.at(-1).method, 'DELETE')
  assert.equal(calls.at(-1).path, '/api/v1/sessions/' + ids[0])
})
test('only the same online installation can have a ready standby and it never enables a session', async () => {
  const { client } = peer()
  const catalog = await client.load()
  assert.equal(catalog.agents[0].standby, true)
  assert.throws(() => client.authority(observed.device_id))
  const library = new assets.Library()
  library.update(catalog)
  assert.equal(library.list('NAS')[0].available, false)
  assert.match(library.list('NAS')[0].detail, /在线 · 待命就绪 · CPU/)
  const associate = (device, ...items) => assets.withRoutes([device], { items })[0].standby
  assert.equal(associate(observed, { ...standby, ready: false }), false)
  assert.equal(associate({ ...observed, online: false }, standby), undefined)
  for (const other of [{ device_id: ids[11] }, { agent_id: ids[11] }]) {
    const stale = { ...standby, ...other }
    assert.equal(associate(catalog.agents[0], stale), undefined)
    assert.throws(() => associate(observed, standby, stale))
  }
  assert.equal(associate(catalog.agents[0]), undefined)
  assert.equal(catalog.agents[0].standby, true)
  for (const bad of [{ ready: 1 }, { agent_id: 'broken' }, { token: 'unexpected' }]) {
    assert.throws(() => associate(observed, { ...standby, ...bad }))
  }
})
test('standby snapshots are optional, session changes invalidate the whole catalog', async () => {
  for (const result of [
    response(null, 404),
    response(null, 503),
    response({ items: [standby, standby] }),
    { status: 200, body: '{"items":[],"items":[]}' },
    Promise.resolve(response({ items: [] })),
  ]) {
    const { client } = peer((req) => (req.path.endsWith('/routes') ? result : undefined))
    const catalog = await client.load()
    assert.equal(catalog.agents[0].standby, undefined)
    assert.equal(catalog.agents[0].online, true)
    assert.ok(client.authority(host.id))
  }
  const { client, invalidated } = peer((req) =>
    req.path.endsWith('/routes') ? response(null, 401) : undefined,
  )
  await assert.rejects(client.load(), { problem: 'wrong-session' })
  assert.equal(invalidated(), 1)
  assert.throws(() => client.authority(host.id))
  for (const data of [
    { enabled: false, items: [] },
    { enabled: true, items: [{ ...observed, online: false, metrics: undefined }] },
  ]) {
    const { client, calls } = peer((req) =>
      req.path.endsWith('/agent/devices') ? response(data) : undefined,
    )
    await client.load()
    assert.ok(!calls.some((r) => r.path.endsWith('/routes')))
  }
})
test('membership is read-only, scoped to the current login and checked against the active plan', async () => {
  const { client, calls } = peer()
  await assert.rejects(client.membership(), { problem: 'wrong-session' })
  assert.equal(calls.length, 0)
  await client.load()
  assert.ok(!calls.some((c) => c.path.endsWith('/membership')))
  assert.equal((await client.membership()).plan, 'free')
  assert.deepEqual(
    calls.slice(-2).map((r) => r.path),
    ['/api/v1/account/membership', '/api/v1/auth/me'],
  )
  assert.ok(calls.every((req) => req.method === 'GET' && !('X-CSRF-Token' in req.headers)))
  const mismatch = peer((req) =>
    req.path.endsWith('/membership')
      ? response({ ...entitlements, plan: 'pro', ends_at: entitlements.period.ends_at })
      : undefined,
  )
  await mismatch.client.load()
  await assert.rejects(mismatch.client.membership())
  for (const identity of [
    { ...user, csrf_token: 'b'.repeat(43) },
    { ...user, user: { ...user.user, id: ids[9] } },
  ]) {
    let changed = false
    const next = peer((req) => (changed && req.path.endsWith('/me') ? response(identity) : undefined))
    await next.client.load()
    changed = true
    await assert.rejects(next.client.membership(), { problem: 'wrong-session' })
    assert.equal(next.invalidated(), 1)
    assert.throws(() => next.client.authority(host.id))
  }
})
test('snippet pages bind to the device, current identity, origin and login', async () => {
  let count = 0
  const { client, calls } = peer((req) => {
    if (req.path.startsWith('/api/v1/snippets/')) return response(saved(370))
    if (req.path.startsWith('/api/v1/snippets')) {
      const index = count++ * 100
      const items = Array.from({ length: 100 }, (_, i) => saved(index + i))
      return response({ items, next_cursor: count === 5 ? null : items.at(-1).id })
    }
  })
  await assert.rejects(client.snippets(host.id))
  await client.load()
  await assert.rejects(client.snippets(observed.device_id))
  const shelf = await client.snippets(host.id)
  assert.equal(shelf.items.length, 500)
  assert.equal(count, 5)
  assert.deepEqual(shelf.destination, {
    device: host.name,
    address: '[2001:db8::1]:22',
    identity: identity.name,
  })
  assert.equal(await shelf.confirm(shelf.items[370]), saved(370).command)
  assert.ok(calls.some((c) => c.path === '/api/v1/snippets?after=' + saved(99).id))
  assert.ok(calls.every((c) => c.method === 'GET'))
  await assert.rejects(shelf.confirm(saved(370)))
  client.clear()
  await assert.rejects(shelf.confirm(shelf.items[370]), { problem: 'wrong-session' })
})
test('a sixth page or mismatched login cannot produce an account snippet catalog', async () => {
  let page = 0
  const { client } = peer((req) => {
    if (req.path.startsWith('/api/v1/snippets')) {
      const items = Array.from({ length: 100 }, (_, i) => saved(page * 100 + i))
      page++
      return response({ items, next_cursor: items.at(-1).id })
    }
  })
  await client.load()
  await assert.rejects(client.snippets(host.id))
  assert.equal(page, 5)
  let changed = false
  const other = peer((req) => {
    if (req.path.endsWith('snippets')) {
      changed = true
      return response({ items: [saved(3)], next_cursor: null })
    }
    if (changed && req.path.endsWith('/me')) return response({ ...user, csrf_token: 'b'.repeat(43) })
  })
  await other.client.load()
  await assert.rejects(other.client.snippets(host.id), { problem: 'wrong-session' })
  assert.equal(other.invalidated(), 1)
})
