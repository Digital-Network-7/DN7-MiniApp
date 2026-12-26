import test from 'node:test'
import assert from 'node:assert/strict'
import { ids, utc, tick } from './shared.mjs'
import { user, host } from './catalog.mjs'
import { scenario, select } from './scenario.mjs'
import { reply } from './ports.mjs'
import wire from '../dist/core/networks.js'

const [a, b, c] = ids.slice(7)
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
