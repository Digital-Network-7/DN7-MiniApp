import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scenario, select, input } from './scenario.mjs'
import { host, observed, user } from './catalog.mjs'
import { tick } from './shared.mjs'
import { reply } from './ports.mjs'
import { profile, previous, record } from './host-key-fixture.mjs'

const path = 'host-keys/' + host.id
const answer = (data) =>
  reply(data, 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ETag: '"' + data.version + '"',
  })
const act = (page, action, token = page.data.keys?.token) =>
  page.keyAction({ currentTarget: { dataset: { action, token } } })
const submitted = ({ requests }) => requests.filter((r) => r.method === 'PUT')

test('only visible linked SSH hosts offer a key review, even before the first capability', async () => {
  const context = scenario({
    respond(route) {
      if (route === 'sessions/capabilities') return reply({ items: [] })
      if (route === path) return answer(record('changed', 5))
    },
  })
  const { page, requests } = context
  await page.onShow()
  const ssh = page.data.rows.find((d) => d.id === host.id)
  assert.ok(!ssh.available && ssh.reviewable)
  assert.equal(page.data.rows.find((d) => d.id === observed.device_id).reviewable, false)
  await page.reviewHost(select(observed.device_id))
  page.search(input('NAS'))
  await page.reviewHost(select(host.id))
  assert.equal(page.data.keys, null)
  assert.equal(requests.filter((r) => r.url.endsWith(path)).length, 0)
  page.search(input('Alpha'))
  await page.reviewHost(select(host.id))
  assert.equal(page.data.keys.phase, 'ready')
  assert.deepEqual(
    page.data.keys.profiles.map((t) => t.fingerprint),
    [profile.fingerprint, previous.fingerprint],
  )
  assert.equal(page.data.keys.profiles[0].address, '[2001:db8::1]:22')
  assert.equal(page.data.keys.profiles[0].device, profile.device_id + ' · v' + profile.device_version)
  assert.equal(
    page.data.keys.profiles[1].identity,
    previous.identity_id + ' · v' + previous.identity_version,
  )
  assert.equal(page.data.keys.version, '5')
  page.editHost(select(host.id))
  page.open(select(host.id))
  await page.personal()
  page.refresh()
  assert.equal(page.data.editor, null)
  assert.equal(page.data.personal, 'closed')
  assert.equal(page.data.terminal, false)
  assert.equal(requests.filter((r) => r.url.endsWith(path)).length, 1)
  const token = page.data.keys.token
  await act(page, 'back')
  assert.equal(page.data.keys, null)
  assert.equal(page.data.query, 'Alpha')
  await page.reviewHost(select(host.id))
  await act(page, 'review', token)
  assert.equal(page.data.keys.phase, 'ready')
  assert.equal(submitted(context).length, 0)
  page.onUnload()
})

test('current confirmation requires an explicit second tap and never asks for a ticket', async () => {
  for (const state of ['pending', 'changed', 'revoked', 'trusted']) {
    const action = state === 'trusted' ? 'revoke' : 'confirm'
    let value = record(state, 2)
    const context = scenario({
      respond(route, request) {
        if (route !== path) return
        if (request.method === 'PUT') value = record(action === 'confirm' ? 'trusted' : 'revoked', 3)
        return answer(value)
      },
    })
    const { page, sockets } = context
    await page.onShow()
    await page.reviewHost(select(host.id))
    const token = page.data.keys.token
    await act(page, action)
    await act(page, 'review')
    await act(page, action, token)
    await act(page, 'cancel')
    await act(page, 'review')
    await act(page, action === 'confirm' ? 'revoke' : 'confirm')
    assert.equal(page.data.keys.phase, 'review')
    assert.equal(submitted(context).length, 0)
    const current = page.data.keys.token
    const write = act(page, action, current)
    assert.equal(page.data.keys.phase, 'saving')
    await act(page, 'back')
    await act(page, 'read')
    await act(page, action, current)
    await write
    assert.equal(page.data.keys.phase, 'saved')
    assert.equal(page.data.keys.version, '3')
    assert.equal(page.data.keys.withdraw, action === 'confirm')
    await act(page, action)
    assert.equal(submitted(context).length, 1)
    assert.deepEqual(JSON.parse(submitted(context)[0].data), { action, target: profile })
    assert.equal(submitted(context)[0].header['If-Match'], '"2"')
    assert.ok(!JSON.stringify(page.data).includes(user.csrf_token))
    await act(page, 'back')
    assert.equal(page.data.keys, null)
    assert.equal(page.data.terminal, false)
    assert.equal(context.requests.filter((r) => r.method === 'POST').length, 0)
    assert.equal(sockets.length, 0)
    page.onUnload()
  }
})

test('lost and stale decisions clear the preview and require an explicit new read', async () => {
  for (const lost of [true, false]) {
    let saved = false
    const context = scenario({
      respond(route, request) {
        if (route !== path) return
        if (request.method === 'PUT') {
          saved = true
          if (!lost) return reply({}, 412)
          request.fail()
          return false
        }
        return answer(saved ? record('trusted', 2) : record())
      },
    })
    const { page } = context
    await page.onShow()
    await page.reviewHost(select(host.id))
    await act(page, 'review')
    const token = page.data.keys.token
    await act(page, 'confirm')
    assert.equal(page.data.keys.phase, lost ? 'uncertain' : 'conflict')
    assert.deepEqual(page.data.keys.profiles, [])
    assert.equal(context.requests.filter((r) => r.url.endsWith(path)).length, 2)
    await act(page, 'confirm', token)
    await act(page, 'read')
    assert.equal(page.data.keys.phase, 'ready')
    assert.equal(page.data.keys.version, '2')
    assert.equal(submitted(context).length, 1)
    page.onUnload()
  }
})
test('hide cancels a pending GET or PUT and invalidates delayed callbacks and old event tokens', async () => {
  for (const phase of ['GET', 'PUT']) {
    let stopped
    const context = scenario({
      respond(route, request) {
        if (route !== path) return
        if (request.method === phase && !stopped) {
          stopped = request
          return false
        }
        return answer(record())
      },
    })
    const { page, time } = context
    await page.onShow()
    const read = page.reviewHost(select(host.id))
    let pending = read
    if (phase === 'PUT') {
      await read
      await act(page, 'review')
      pending = act(page, 'confirm')
    }
    await tick()
    assert.equal(stopped.method, phase)
    const old = page.data.keys.token
    page.onHide()
    assert.equal(page.data.keys, null)
    assert.equal(time.pending(), 0)
    stopped.success(answer(record('trusted', 2)))
    await pending
    assert.equal(page.data.stage, 'offline')
    assert.ok(!JSON.stringify(page.data).includes(profile.fingerprint))
    await page.onShow()
    await page.reviewHost(select(host.id))
    await act(page, 'review', old)
    assert.equal(page.data.keys.phase, 'ready')
    assert.equal(submitted(context).length, phase === 'PUT' ? 1 : 0)
    page.onUnload()
  }
})
test('no stale proposal or fingerprint survives a changed login or a previously seen 404', async () => {
  for (const expired of [false, true]) {
    let second = false
    const { page, requests } = scenario({
      respond(route) {
        if (route === 'auth/me' && second && expired)
          return reply({ ...user, csrf_token: 'b'.repeat(43) })
        if (route === path)
          return second ? reply({ error: { code: 'not_found' } }, 404) : answer(record('trusted', 3))
      },
    })
    await page.onShow()
    await page.reviewHost(select(host.id))
    second = true
    await act(page, 'read')
    if (expired) {
      assert.equal(page.data.stage, 'expired')
      assert.equal(page.data.keys, null)
    } else {
      assert.equal(page.data.keys.phase, 'conflict')
      await act(page, 'back')
      page.open(select(host.id))
      await tick()
      assert.ok(!requests.some((r) => r.method === 'POST'))
    }
    assert.ok(!JSON.stringify(page.data).includes(profile.fingerprint))
    page.onUnload()
  }
})
