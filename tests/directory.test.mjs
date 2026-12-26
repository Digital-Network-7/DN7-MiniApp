import test from 'node:test'
import assert from 'node:assert/strict'
import { scenario, select } from './scenario.mjs'
import { user, host, observed, standby } from './catalog.mjs'
import { reply } from './ports.mjs'
import assets from '../dist/core/assets.js'

const id = (n) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')
const rows = Array.from({ length: 128 }, (_, i) => ({
  ...observed,
  device_id: id(i + 1),
  agent_id: id(i + 500),
  device_name: 'Offline ' + (i + 1),
  online: false,
  metrics: undefined,
}))
const cursor = id(128)
const pageOne = { enabled: true, items: rows, next_cursor: cursor }
const live = { ...observed, device_id: id(129), agent_id: id(799) }
const pageTwo = { enabled: true, items: [live] }
const report = { items: [{ ...standby, device_id: live.device_id, agent_id: live.agent_id }] }
const flip = (page, action, token = page.data.agentPage?.token) =>
  page.agentBatch({ currentTarget: { dataset: { action, token } } })
const directory = (path) => {
  if (path === 'agent/devices') return reply(pageOne)
  if (path === 'agent/devices?after=' + cursor) return reply(pageTwo)
  if (path === 'agent/routes?after=' + cursor) return reply(report)
}

test('only complete and ascending directory pages can advance, and online views cannot continue', () => {
  const first = JSON.parse(JSON.stringify(pageOne))
  assert.deepEqual(assets.agents(first), first)
  assert.deepEqual(assets.agents(pageTwo), pageTwo)
  for (const patch of [
    { next_cursor: null },
    { next_cursor: id(100) },
    { items: first.items.slice(1) },
    { items: [first.items[1], first.items[0], ...first.items.slice(2)] },
    { items: [...first.items, live] },
  ])
    assert.throws(() => assets.agents({ ...first, ...patch }))
  assert.throws(() => assets.agents(pageTwo, live.device_id))
  assert.throws(() => assets.agents(first, 'online'))
  assert.throws(() => assets.agents({ ...first, next_cursor: undefined }, 'online'))
  assert.throws(() => assets.withRoutes([live], report, live.device_id))
  assert.equal(assets.withRoutes([live], report, cursor)[0].standby, true)
})

test('directory batches are explicit, preserve local favorites and keep the standby cursor bound', async () => {
  const { page, requests, sockets } = scenario({ respond: directory })
  await page.onShow()
  assert.equal(page.data.stage, 'ready')
  assert.equal(page.data.total, 129)
  assert.equal(page.data.agentPage.first, false)
  assert.equal(page.data.agentPage.next, true)
  assert.ok(!JSON.stringify(page.data.agentPage).includes(cursor))
  assert.equal(requests.filter((r) => r.url.includes('after')).length, 0)
  page.favorite(select(rows[0].device_id))
  const token = page.data.agentPage.token
  await flip(page, 'next')
  assert.equal(page.data.agentPage.first, true)
  assert.equal(page.data.agentPage.next, false)
  assert.equal(page.data.rows[0].id, live.device_id)
  assert.match(page.data.rows[0].detail, /待命就绪/)
  assert.ok(page.data.rows.some((r) => r.id === host.id))
  const n = requests.length
  await flip(page, 'first', token)
  assert.equal(requests.length, n)
  await page.refresh()
  assert.equal(page.data.rows[0].id, live.device_id)
  await flip(page, 'first')
  assert.equal(page.data.rows[0].id, rows[0].device_id)
  assert.equal(page.data.rows[0].favorite, true)
  assert.equal(sockets.length, 0)
  page.onHide()
  assert.equal(page.data.agentPage, null)
  page.onUnload()
})

test('a login switch before a new page invalidates navigation before using the old cursor', async () => {
  let replaced = false
  const { page, requests } = scenario({
    respond(path) {
      if (replaced && path === 'auth/me') return reply({ ...user, csrf_token: 'd'.repeat(43) })
      return directory(path)
    },
  })
  await page.onShow()
  replaced = true
  await flip(page, 'next')
  assert.equal(page.data.stage, 'expired')
  assert.equal(requests.filter((r) => r.url.includes('after=')).length, 0)
  assert.equal(page.data.agentPage, null)
  assert.deepEqual(page.data.rows, [])
  page.onUnload()
})

for (const mode of ['editor', 'identities', 'keys']) {
  test('closing ' + mode + ' preserves directory position only within the same login', async () => {
    const { record } = await import('./host-key-fixture.mjs')
    for (const later of [false, true]) {
      for (const changed of [false, true]) {
        let replaced = false
        const { page, requests, sockets } = scenario({
          respond(path) {
            if (path === 'host-keys/' + host.id)
              return reply(record('changed', 5), 200, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
                ETag: '"5"',
              })
            if (path === 'auth/me' && replaced) return reply({ ...user, csrf_token: 'e'.repeat(43) })
            return directory(path)
          },
        })
        await page.onShow()
        if (later) await flip(page, 'next')
        page.search({ detail: { value: 'Alpha' } })
        page.favorite(select(host.id))
        const previous = page.data.agentPage.token
        if (mode === 'keys') await page.reviewHost(select(host.id))
        else if (mode === 'editor') page.editHost(select(host.id))
        else page.identities()
        const token = (mode === 'keys' ? page.data.keys : page.data.editor).token
        const before = requests.length
        replaced = changed
        const event = { currentTarget: { dataset: { action: 'back', token } } }
        if (mode === 'keys') await page.keyAction(event)
        else await page.editAction(event)
        assert.equal(sockets.length, 0)
        assert.equal(page.data.stage, changed ? 'expired' : 'ready')
        if (changed) {
          assert.deepEqual(page.data.rows, [])
          assert.equal(page.data.agentPage, null)
          assert.equal(
            requests.slice(before).some((r) => r.url.includes('/agent/')),
            false,
          )
        } else {
          assert.notEqual(page.data.agentPage.token, previous)
          assert.equal(page.data.agentPage.first, later)
          assert.equal(page.data.query, 'Alpha')
          assert.equal(page.data.rows[0].favorite, true)
          assert.ok(
            requests
              .slice(before)
              .some((r) => r.url.endsWith('agent/devices' + (later ? '?after=' + cursor : ''))),
          )
          const n = requests.length
          await flip(page, later ? 'first' : 'next', previous)
          assert.equal(requests.length, n)
        }
        assert.ok(!JSON.stringify(page.data).includes(user.csrf_token))
        page.onUnload()
      }
    }
  })
}
