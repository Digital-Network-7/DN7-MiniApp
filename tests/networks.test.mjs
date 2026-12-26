import test from 'node:test'
import assert from 'node:assert/strict'
import { ids, utc, tick } from './shared.mjs'
import { user, host, observed, standby } from './catalog.mjs'
import { scenario, select } from './scenario.mjs'
import { reply } from './ports.mjs'
import wire from '../dist/core/networks.js'
import intents from '../dist/core/network-requests.js'

const [a, b, c] = ids.slice(9)
const now = utc / 1000
const first = {
  id: a,
  revision: 1,
  created_at: 10,
  region: 'mainland',
  name: '北京',
  keep_rank: null,
  state: 'eligible',
  on_expiry: null,
}
const second = { ...first, id: b, revision: 2, name: '上海', state: 'frozen_limit' }
const foreign = {
  ...first,
  id: c,
  revision: 2,
  name: 'Tokyo',
  region: 'overseas',
  state: 'frozen_region',
}
const view = {
  plan: 'free',
  limit: 1,
  remaining: 0,
  ends_at: null,
  notice_days: null,
  forwarding: false,
  observed_at: now,
  revision: 5,
  items: [foreign, first, second],
}
const empty = { ...view, revision: 1, remaining: 1, items: [] }
const net = (body, status = 200) =>
  reply(body, status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
const click = (page, action, id = '', token = page.data.networkPanel.token) =>
  page.networkAction({ currentTarget: { dataset: { token, action, id } } })
const add = (page, region = 'mainland', name = '设置') =>
  page.networkSubmit({
    currentTarget: { dataset: { token: page.data.networkPanel.token } },
    detail: { value: { name, region } },
  })
const read = (value) => wire.networks(JSON.stringify(value))

test('validate order and forecast including two overseas networks after downgrade', () => {
  const data = read(view)
  const order = [c, b]
  assert.equal(wire.project('free', data.items, order).get(b), 'eligible')
  assert.equal(wire.project('free', data.items, order).get(a), 'frozen_limit')
  assert.equal(wire.project('free', data.items, order).get(c), 'frozen_region')
  const two = read({ ...view, remaining: 1, items: [foreign, { ...foreign, id: b, name: 'Seoul' }] })
  assert.throws(() => wire.command(two, { kind: 'create', name: 'new', region: 'overseas' }))
  assert.equal(wire.command(two, { kind: 'create', name: 'new', region: 'mainland' }).method, 'POST')
  assert.throws(() => wire.command(data, { kind: 'order', ids: [b, b] }))
  assert.throws(() => wire.command(data, { kind: 'remove', id: '../test' }))
  assert.throws(() => wire.command(data, { kind: 'create', name: 'new', region: 'mainland' }))
  const newNet = { ...first, created_at: now }
  const before = read(empty)
  wire.confirm(
    before,
    { kind: 'create', name: '北京', region: 'mainland' },
    read({ ...view, revision: 2, items: [newNet] }),
  )
  assert.throws(() =>
    wire.confirm(
      before,
      { kind: 'create', name: 'b', region: 'mainland' },
      read({ ...view, revision: 2, items: [newNet] }),
    ),
  )
  assert.throws(() => wire.networks(JSON.stringify(view).replace('"limit":1', '"limit":1,"limit":1')))
})

for (const [label, patch] of Object.entries({
  slots: { remaining: 1 },
  active: { forwarding: true },
  revision: { revision: 1 },
  plan: { plan: 'ultra' },
  unknown: { relay_id: 'r01' },
  future: { observed_at: 9 },
  indicator: { notice_days: 1 },
  repeated: { items: [first, first] },
  inconsistent: { items: [first, { ...second, state: 'eligible' }] },
  region: { items: [{ ...first, region: 'other' }] },
  rank: { items: [{ ...first, keep_rank: 2 }] },
  name: { items: [{ ...first, name: '\u202ex' }] },
  misordered: { items: [first, { ...second, keep_rank: 1 }] },
  unpaid: { ends_at: now + 10 },
  id: { items: [{ ...first, id: 'bad' }] },
}))
  test('reject malformed ' + label, () => assert.throws(() => read({ ...view, ...patch })))

test('rank swap previews and submits exactly the reviewed network IDs', async () => {
  const moved = {
    ...view,
    revision: 6,
    items: [
      { ...foreign, keep_rank: 1 },
      { ...first, revision: 2, keep_rank: 3, state: 'frozen_limit' },
      { ...second, revision: 3, keep_rank: 2, state: 'eligible' },
    ],
  }
  const { page, patches, sockets, requests } = scenario({
    respond(path) {
      if (path === 'networks') return net(view)
      if (path === 'networks/order') return net(moved)
    },
  })
  await page.onShow()
  await page.manageNetworks()
  assert.deepEqual(
    page.data.networkPanel.rows.map((r) => r.current),
    ['分区冻结', '已保留', '超额冻结'],
  )
  const old = page.data.networkPanel.token
  await click(page, 'order')
  await click(page, 'up', '2')
  assert.equal(page.data.networkPanel.rows[1].name, '上海')
  assert.equal(page.data.networkPanel.rows[1].change, true)
  await click(page, 'save', '', old)
  assert.equal(
    requests.some((r) => r.method === 'PUT'),
    false,
  )
  const accepted = page.data.networkPanel.token
  await Promise.all([click(page, 'save', '', accepted), click(page, 'save', '', accepted)])
  const writes = requests.filter((r) => r.method === 'PUT')
  assert.equal(writes.length, 1)
  assert.deepEqual(JSON.parse(writes[0].data), { network_ids: [c, b, a] })
  assert.equal(writes[0].header['If-Match'], '"5"')
  assert.equal(writes[0].header['X-CSRF-Token'], user.csrf_token)
  assert.equal(page.data.networkPanel.page, 'view')
  assert.equal(page.data.networkPanel.rows[1].change, false)
  page.open(select(host.id))
  assert.equal(sockets.length, 0)
  for (const secret of [a, b, c, user.csrf_token, user.user.email])
    assert.ok(!JSON.stringify(patches).includes(secret))
  await click(page, 'exit')
  assert.equal(page.data.networkPanel, null)
  page.onUnload()
})

test('only same-generation, eligible edits can leave the device and lost replies never retry', async () => {
  let saved = false
  const { page, requests } = scenario({
    respond(path, req) {
      if (path !== 'networks') return
      if (req.method === 'GET') return net(saved ? { ...view, items: [first] } : empty)
      saved = true
      return net({ unexpected: true })
    },
  })
  await page.onShow()
  await page.manageNetworks()
  await click(page, 'new')
  await add(page, 'overseas')
  await add(page, 'mainland', '\ncontrol')
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0)
  await add(page, 'mainland', '北京')
  assert.equal(page.data.networkPanel.page, 'stale')
  assert.match(page.data.networkPanel.feedback, /结果待确认/)
  await click(page, 'reload')
  assert.equal(page.data.networkPanel.rows.length, 1)
  assert.equal(requests.filter((r) => r.method === 'POST').length, 1)
  await click(page, 'delete', '0')
  assert.equal(requests.filter((r) => r.method === 'DELETE').length, 0)
  page.onUnload()
})

test('membership observation expiry and hiding both invalidate stale page events', async () => {
  const paid = {
    ...view,
    revision: 4,
    plan: 'pro',
    limit: 2,
    notice_days: 1,
    ends_at: now + 5,
    items: [
      { ...first, on_expiry: 'eligible' },
      { ...foreign, state: 'eligible', on_expiry: 'frozen_region' },
    ],
  }
  const { page, time, requests } = scenario({
    respond(path) {
      if (path === 'networks') return net(paid)
      if (path === 'auth/me') return reply({ ...user, user: { ...user.user, plan: 'pro' } })
    },
  })
  await page.onShow()
  await page.manageNetworks()
  assert.equal(page.data.networkPanel.rows[1].later, '分区冻结')
  await click(page, 'remove', '1')
  const token = page.data.networkPanel.token
  time.advance(4999)
  assert.equal(page.data.networkPanel.page, 'remove')
  time.advance(1)
  assert.equal(page.data.networkPanel.page, 'stale')
  await click(page, 'delete', '', token)
  page.onHide()
  await click(page, 'delete', '', token)
  assert.equal(page.data.networkPanel, null)
  assert.equal(time.pending(), 0)
  assert.equal(
    requests.some((r) => r.method === 'DELETE'),
    false,
  )
  page.onUnload()
})

test('a replaced session and a late read cannot leave private names displayed', async () => {
  let changed = false
  const { page } = scenario({
    respond(path) {
      if (path === 'networks') {
        changed = true
        return net(view)
      }
      if (changed && path === 'auth/me') return reply({ ...user, csrf_token: 'b'.repeat(43) })
    },
  })
  await page.onShow()
  await page.manageNetworks()
  assert.equal(page.data.stage, 'expired')
  assert.equal(page.data.networkPanel, null)
  page.onUnload()
  let delayed
  const other = scenario({
    respond(path, req) {
      if (path === 'networks') {
        delayed = req
        return false
      }
    },
  })
  await other.page.onShow()
  const pending = other.page.manageNetworks()
  await tick()
  other.page.onHide()
  delayed.success(net(view))
  await pending
  assert.equal(other.page.data.networkPanel, null)
  assert.equal(other.time.pending(), 0)
  other.page.onUnload()
})

test('the disconnected build makes no network or socket attempt', async () => {
  const { page, requests, sockets } = scenario({ configured: false })
  await page.onShow()
  await page.manageNetworks()
  assert.equal(page.data.networkPanel, null)
  assert.equal(requests.length + sockets.length, 0)
  page.onUnload()
})

const requestPath = 'networks/' + a + '/requests'
const entry = {
  device_id: observed.device_id,
  agent_id: observed.agent_id,
  device_name: observed.device_name,
  requested_at: now,
  delivery: 'pending',
}
const requestsPage = { network_id: a, revision: 5, items: [entry], next: null, forwarding: false }
const startPage = async (options) => {
  const result = scenario(options)
  await result.page.onShow()
  await result.page.manageNetworks()
  await click(result.page, 'devices', '1')
  return result
}

test('request pages cap each response, reject mismatched bindings and reserve the larger limit for exact routes', () => {
  const generated = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const items = Array.from({ length: 64 }, (_, i) => ({
    ...entry,
    device_name: '北'.repeat(80),
    agent_id: generated(i + 1),
    device_id: generated(i + 100),
  }))
  const full = { ...requestsPage, items, next: generated(64) }
  const parse = (value) => intents.readList(JSON.stringify(value), a, 5)
  assert.ok(Buffer.byteLength(JSON.stringify(full)) > 16384)
  assert.equal(parse(full).next, generated(64))
  for (const patch of [
    { network_id: b },
    { forwarding: true },
    { revision: 6 },
    { next: generated(3) },
    { items: [...items, entry] },
    { items: items.slice().reverse() },
    { items: [{ ...entry, delivery: 'enabled' }], next: null },
    { items: [items[0], { ...items[1], device_id: items[0].device_id }], next: null },
  ])
    assert.throws(() => parse({ ...full, ...patch }))
  assert.throws(() => intents.readList(JSON.stringify(full), a, 5, generated(1)))
  assert.throws(() =>
    intents.readList(
      JSON.stringify(full).replace('"forwarding":', '"forwarding":false,"forwarding":'),
      a,
      5,
    ),
  )
  assert.equal(intents.isRequest('/' + requestPath), true)
  assert.equal(intents.isRequest('/' + requestPath + '?after=' + b, true), true)
  for (const path of [
    '/networks/' + a,
    '/networks/order',
    '/' + requestPath + '?after=' + b,
    '/' + requestPath + '/',
    '/networks/../requests',
  ])
    assert.equal(intents.isRequest(path), false)
})

test('confirmation binds a ready installation, keeps IDs private and needs no route to withdraw', async () => {
  let revision = 5
  let present = false
  let confirmed = false
  let online = true
  const writes = []
  const { page, patches, sockets } = await startPage({
    respond(path, req) {
      if (path === 'networks') return net({ ...view, revision })
      if (path === 'agent/routes' && !online) return net({ items: [] })
      if (path !== requestPath) return
      if (req.method === 'GET')
        return net({
          ...requestsPage,
          revision,
          items: present ? [{ ...entry, delivery: confirmed ? 'acknowledged' : 'pending' }] : [],
        })
      const input = JSON.parse(req.data)
      writes.push({ input, version: req.header['If-Match'], csrf: req.header['X-CSRF-Token'] })
      present = input.requested
      return net({
        network_id: a,
        agent_id: entry.agent_id,
        device_id: entry.device_id,
        requested: present,
        revision: ++revision,
        forwarding: false,
      })
    },
  })
  const list = () => page.data.networkPanel.devices
  assert.equal(list().mode, 'list')
  await click(page, 'choose')
  assert.equal(list().rows[0].name, entry.device_name)
  const stale = page.data.networkPanel.token
  await click(page, 'request', '0')
  await click(page, 'commit', '', stale)
  assert.equal(writes.length, 0)
  await click(page, 'cancel')
  await click(page, 'request', '0')
  const confirmation = page.data.networkPanel.token
  await click(page, 'commit')
  await click(page, 'commit', '', confirmation)
  assert.equal(list().rows[0].status, '等待节点回执')
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0], {
    version: '"5"',
    csrf: user.csrf_token,
    input: { agent_id: entry.agent_id, device_id: entry.device_id, confirm: true, requested: true },
  })
  confirmed = true
  online = false
  await click(page, 'refresh')
  assert.equal(list().rows[0].status, '节点已确认通知')
  await click(page, 'withdraw', '0')
  await click(page, 'commit')
  assert.equal(writes[1].input.requested, false)
  assert.equal(writes[1].version, '"6"')
  assert.equal(list().rows.length, 0)
  for (const secret of [a, entry.agent_id, user.csrf_token])
    assert.ok(!JSON.stringify(patches).includes(secret))
  // The hosts page keys each asset by device ID. The request sheet only sees local row indices.
  assert.ok(!JSON.stringify(patches.map((patch) => patch.networkPanel)).includes(entry.device_id))
  assert.equal(sockets.length, 0)
  page.onUnload()
})

test('only current standby proofs can appear as candidates, and frozen networks never offer new requests', async () => {
  const { page } = await startPage({
    respond(path) {
      if (path === 'networks') return net(view)
      if (path === 'agent/routes') return net({ items: [{ ...standby, agent_id: c }] })
      if (path === requestPath) return net({ ...requestsPage, items: [] })
      if (path === 'networks/' + b + '/requests') return net({ ...requestsPage, network_id: b })
    },
  })
  await click(page, 'choose')
  assert.deepEqual(page.data.networkPanel.devices.rows, [])
  await click(page, 'back')
  await click(page, 'devices', '2')
  await click(page, 'choose')
  assert.equal(page.data.networkPanel.devices.frozen, true)
  assert.equal(page.data.networkPanel.devices.mode, 'list')
  await click(page, 'withdraw', '0')
  assert.equal(page.data.networkPanel.devices.adding, false)
  page.onUnload()
})

for (const [code, stage] of [
  ['network_region', 'ready'],
  ['csrf_invalid', 'expired'],
  ['unknown', 'expired'],
]) {
  test('only a typed region denial preserves the login (' + code + ')', async () => {
    const { page, requests } = await startPage({
      respond(path, req) {
        if (path === 'networks') return net(view)
        if (path !== requestPath) return
        return req.method === 'PUT'
          ? net({ error: { code } }, 403)
          : net({ ...requestsPage, items: [] })
      },
    })
    await click(page, 'choose')
    await click(page, 'request', '0')
    await click(page, 'commit')
    assert.equal(requests.filter((req) => req.method === 'PUT').length, 1)
    if (stage === 'ready') {
      assert.match(page.data.networkPanel.feedback, /分区不一致/)
      await click(page, 'reload')
      assert.equal(page.data.networkPanel.page, 'view')
    } else {
      assert.ok(!page.data.networkPanel)
    }
    page.onUnload()
  })
}

test('a lost request reply cannot retry, reloading reconciles the stored intent', async () => {
  let revision = 5
  const { page, requests } = await startPage({
    respond(path, req) {
      if (path === 'networks') return net({ ...view, revision })
      if (path !== requestPath) return
      if (req.method === 'GET')
        return net({ ...requestsPage, revision, items: revision === 5 ? [] : [entry] })
      revision++
      req.fail()
      return false
    },
  })
  await click(page, 'choose')
  await click(page, 'request', '0')
  const token = page.data.networkPanel.token
  await click(page, 'commit')
  assert.equal(page.data.networkPanel.page, 'stale')
  assert.match(page.data.networkPanel.feedback, /不会自动重试/)
  await click(page, 'commit', '', token)
  await click(page, 'reload')
  await click(page, 'devices', '1')
  assert.equal(page.data.networkPanel.devices.rows[0].name, entry.device_name)
  assert.equal(requests.filter((request) => request.method === 'PUT').length, 1)
  page.onUnload()
})

test('a pending withdrawal is discarded when its snapshot expires', async () => {
  const { page, time, requests } = await startPage({
    respond(path) {
      if (path === 'networks') return net(view)
      if (path === requestPath) return net(requestsPage)
    },
  })
  await click(page, 'withdraw', '0')
  const token = page.data.networkPanel.token
  time.advance(300_000)
  assert.equal(page.data.networkPanel.page, 'stale')
  assert.ok(!JSON.stringify(page.data.networkPanel).includes(entry.device_name))
  await click(page, 'commit', '', token)
  assert.equal(requests.filter((request) => request.method === 'PUT').length, 0)
  page.onUnload()
})

test('the chooser checks online controls when the first directory page is all offline', async () => {
  const id = (n) => '30000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const records = Array.from({ length: 128 }, (_, i) => ({
    device_id: id(i + 1),
    agent_id: id(i + 500),
    online: false,
    device_name: 'Offline',
  }))
  const active = { ...observed, device_id: id(135), agent_id: id(900) }
  const { page, requests } = await startPage({
    respond(path) {
      if (path === 'networks') return net(view)
      if (path === requestPath) return net({ ...requestsPage, items: [] })
      if (path === 'agent/devices')
        return net({ enabled: true, items: records, next_cursor: id(128) })
      if (path === 'agent/devices?online=1') return net({ enabled: true, items: [active] })
      if (path === 'agent/routes?online=1')
        return net({
          items: [{ device_id: active.device_id, agent_id: active.agent_id, ready: true }],
        })
    },
  })
  await click(page, 'choose')
  assert.equal(page.data.networkPanel.devices.rows.length, 1)
  assert.equal(page.data.networkPanel.devices.rows[0].name, active.device_name)
  assert.equal(requests.filter((r) => r.url.includes('online=1')).length, 2)
  assert.ok(!requests.some((r) => r.url.includes('?after=')))
  page.onUnload()
})

test('a mixed Pro downgrade forecasts the frozen mainland configuration being restored', async () => {
  const items = [
    { ...foreign, state: 'eligible', on_expiry: 'frozen_region', created_at: 10 },
    {
      ...foreign,
      id: b,
      name: 'Seoul',
      state: 'eligible',
      on_expiry: 'frozen_region',
      created_at: 11,
    },
    { ...first, created_at: 12, state: 'frozen_limit', on_expiry: 'eligible' },
  ]
  const current = {
    ...view,
    plan: 'pro',
    limit: 2,
    remaining: 0,
    ends_at: now + 84000,
    notice_days: 1,
    items,
  }
  const { page } = scenario({
    respond(path) {
      if (path === 'networks') return net(current)
      if (path === 'auth/me') return reply({ ...user, user: { ...user.user, plan: 'pro' } })
    },
  })
  await page.onShow()
  await page.manageNetworks()
  const panel = page.data.networkPanel
  assert.deepEqual(
    panel.rows.map((r) => r.current),
    ['已保留', '已保留', '超额冻结'],
  )
  assert.deepEqual(
    panel.rows.map((r) => r.later),
    ['分区冻结', '分区冻结', '解除冻结'],
  )
  assert.ok(panel.rows[2].frozen)
  await page.onHide()
})

test('network request labels follow Agent V1 Unicode boundaries, including older byte-order marks', () => {
  const read = (name) =>
    intents.readList(
      JSON.stringify({
        ...requestsPage,
        items: [{ ...entry, device_name: name }],
      }),
      a,
      5,
    )
  for (const name of ['\ufeff边界', '旧名称\ufeff', '\ufeff', '\ufeff' + '🛰'.repeat(79)]) {
    assert.equal(read(name).items[0].name, name)
  }
  for (const name of [
    ' message',
    'name\u3000',
    '\u0085test',
    '\u202eabc',
    'abc\0d',
    '\ufeff' + '🛰'.repeat(80),
  ]) {
    assert.throws(() => read(name))
  }
})

const generatedID = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const requestRows = Array.from({ length: 64 }, (_, i) => ({
  ...entry,
  device_id: generatedID(i + 1000),
  agent_id: generatedID(i + 100),
}))
const many = { ...requestsPage, items: requestRows, next: requestRows[63].agent_id }
const lookup = requestPath + '/candidates'
const pair = { device_id: observed.device_id, agent_id: observed.agent_id }
const freeSet = { network_id: a, revision: 5, forwarding: false, items: [] }
test('both ends of a multi-page device request list intersect a single online set before offering candidates', async () => {
  for (const last of [true, false]) {
    const { page, requests } = await startPage({
      respond(path) {
        if (path === 'networks') return net(view)
        if (path === requestPath) return net(many)
        if (path === requestPath + '?after=' + many.next)
          return net({
            ...requestsPage,
            items: [{ ...entry, agent_id: generatedID(300), device_id: generatedID(1300) }],
          })
        if (path === lookup) return net(freeSet)
      },
    })
    if (last) await click(page, 'next')
    await click(page, 'choose')
    assert.equal(page.data.networkPanel.devices.mode, 'choose')
    assert.deepEqual(page.data.networkPanel.devices.rows, [])
    assert.equal(requests.filter((r) => r.url.endsWith(lookup)).length, 1)
    assert.equal(requests.filter((r) => r.url.includes('?after=')).length, Number(last))
    assert.ok(requests.every((r) => r.method !== 'PUT'))
    page.onUnload()
  }
})

test('candidate results bind to the exact revision, device and installation without weakening withdrawal', async () => {
  for (const [response, count] of [
    [net({ ...freeSet, items: [pair] }), 1],
    [net({ ...freeSet, items: [{ ...pair, agent_id: generatedID(400) }] }), 0],
    [net({ ...freeSet, items: [pair, pair] }), -1],
    [net({ ...freeSet, revision: 6, items: [pair] }), -1],
    [net({ ...freeSet, network_id: b, items: [pair] }), -1],
    [net({ ...freeSet, forwarding: true, items: [pair] }), -1],
    [net({ ...freeSet, items: [{ ...pair, relay: 'private' }] }), -1],
    [net({ error: { code: 'not_found' } }, 404), -1],
  ]) {
    const { page, requests } = await startPage({
      respond(path) {
        if (path === 'networks') return net(view)
        if (path === requestPath) return net(many)
        if (path === lookup) return response
      },
    })
    await click(page, 'choose')
    if (count < 0) {
      assert.notEqual(page.data.networkPanel.devices?.mode, 'choose')
      assert.match(page.data.networkPanel.feedback, /刷新/)
    } else {
      assert.equal(page.data.networkPanel.devices.rows.length, count)
    }
    assert.ok(requests.every((r) => r.method !== 'PUT'))
    page.onUnload()
  }
})

test('a legacy service without cross-page lookup cannot offer duplicates or block a visible withdrawal', async () => {
  const { page, requests } = await startPage({
    respond(path) {
      if (path === 'networks') return net(view)
      if (path === requestPath) return net(many)
      if (path === lookup) return net({ error: { code: 'not_found' } }, 404)
    },
  })
  await click(page, 'choose')
  assert.equal(page.data.networkPanel.devices.mode, 'list')
  await click(page, 'withdraw', '0')
  assert.equal(page.data.networkPanel.devices.mode, 'confirm')
  assert.equal(page.data.networkPanel.devices.adding, false)
  assert.ok(requests.every((r) => r.method !== 'PUT'))
  page.onUnload()
})
test('online exclusions accept the listener capacity and reject any extra item even within the byte limit', async () => {
  for (const n of [128, 129]) {
    const items = Array.from({ length: n }, (_, i) => ({
      device_id: generatedID(i + 3000),
      agent_id: generatedID(i + 4000),
    }))
    const reply = { ...freeSet, items }
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 16384)
    const { page } = await startPage({
      respond(path) {
        if (path === 'networks') return net(view)
        if (path === requestPath) return net(many)
        if (path === lookup) return net(reply)
      },
    })
    await click(page, 'choose')
    assert.equal(page.data.networkPanel.devices?.mode === 'choose', n === 128)
    page.onUnload()
  }
})

test('only a bounded no-store Relay rejection proves the request was refused', async () => {
  const rejected = { error: { code: 'relay_unavailable' } }
  for (const [result, known] of [
    [net(rejected, 503), true],
    [reply(rejected, 503), false],
    [net({ ...rejected, more: true }, 503), false],
    [net({ error: { code: 'service_unavailable' } }, 503), false],
    [net(rejected, 502), false],
    [{ ...net(rejected, 503), data: new ArrayBuffer(1025) }, false],
    [
      {
        ...net(rejected, 503),
        header: { 'cache-control': 'no-store', 'content-type': 'text/plain' },
      },
      false,
    ],
    [
      {
        ...net(rejected, 503),
        data: Uint8Array.from(Buffer.from('{"error":{"code":"unknown","code":"relay_unavailable"}}'))
          .buffer,
      },
      false,
    ],
  ]) {
    const { page, requests } = await startPage({
      respond(path, req) {
        if (path === 'networks') return net(view)
        if (path === requestPath)
          return req.method === 'PUT' ? result : net({ ...requestsPage, items: [] })
      },
    })
    await click(page, 'choose')
    await click(page, 'request', '0')
    const confirmation = page.data.networkPanel.token
    await click(page, 'commit')
    assert.equal(page.data.stage, 'ready')
    assert.equal(page.data.networkPanel.page, 'stale')
    assert.match(page.data.networkPanel.feedback, known ? /节点.*未受理/ : /刷新核对申请/)
    await click(page, 'commit', '', confirmation)
    assert.equal(requests.filter((req) => req.method === 'PUT').length, 1)
    page.onUnload()
  }
})
