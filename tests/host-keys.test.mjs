import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import keys from '../dist/core/hostkeys.js'
import { validALabels } from '../scripts/destinations.mjs'
import { ids, initial, tick, waitable, grant } from './shared.mjs'
import { host, user, observed } from './catalog.mjs'
import { peer, response } from './peer.mjs'
import { peer as files, make } from './transfer-fixture.mjs'
import { keyPath, profile, previous, record, reviewed, missing } from './host-key-fixture.mjs'

test('Core V1 original host key bytes and disjoint roles, 11 accepted and 83 rejected', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/host-keys-v1.json', import.meta.url)))
  assert.equal(fixture.commit, '00cd1a5065a03ba2d239b822fb4b5f70b7d96e6e94cf2848f78c0d706016b8fd')
  assert.equal(fixture.cases.length, 94)
  assert.equal(fixture.cases.filter((x) => x.kind === 'valid').length, 11)
  for (const { kind, name, raw } of fixture.cases) {
    for (const role of ['review', 'decision']) {
      if (kind === 'valid' && name.startsWith(role + '.')) {
        const data = keys[role](raw, validALabels)
        assert.deepEqual(data, JSON.parse(raw), name)
        assert.deepEqual(keys[role](JSON.stringify(data), validALabels), data, name)
        assert.ok(Object.isFrozen(data) && Object.isFrozen(data.target))
      } else assert.throws(() => keys[role](raw, validALabels), name)
    }
  }
})
test('strict original entity limit, explicit IDNA policy and noncanonical hosts', () => {
  const raw = JSON.stringify(record())
  const full = raw.padEnd(4096)
  assert.deepEqual(keys.review(full), record())
  for (const bad of [
    full + ' ',
    '\ufeff' + raw,
    raw.replace('"version"', '"ver\\u0073ion":2,"version"'),
    raw.replace('"port":22', '"port":22.0'),
  ])
    assert.throws(() => keys.review(bad))
  const name = (host) => JSON.stringify(record('pending', 1, { target: { ...profile, host } }))
  assert.throws(() => keys.review(name('xn--fsq.example')))
  assert.equal(keys.review(name('xn--fsq.example'), validALabels).target.host, 'xn--fsq.example')
  for (const bad of [
    'xn--a.example',
    'xn--bcher-kva-.test',
    'a.0x',
    'a.012',
    '[::1]',
    '::ffff:c000:201',
    '192.168.01.002',
    'aB.example',
    'EXAMPLE.test',
  ])
    assert.throws(() => keys.review(name(bad), validALabels), bad)
})

async function session(custom) {
  const result = peer(custom)
  await result.client.load()
  return result
}

test('review is lazy, selected-device only and invalidates cached access', async () => {
  const { client, calls } = await session((r) =>
    r.path === keyPath ? reviewed(record()) : undefined,
  )
  const old = client.authority(host.id)
  assert.throws(() => client.hostKeys(observed.device_id))
  const control = client.hostKeys(host.id)
  await assert.rejects(
    old.issue(initial, () => true),
    { problem: 'wrong-session' },
  )
  assert.throws(() => client.authority(host.id))
  assert.throws(() => client.inventory())
  assert.equal(calls.filter((r) => r.path === keyPath).length, 0)
  assert.deepEqual(await control.read(), record())
  const request = calls.find((r) => r.path === keyPath)
  assert.deepEqual(request.headers, { Accept: 'application/json' })
  assert.equal(request.method, 'GET')
  assert.equal(request.body, undefined)
  control.close()
  await assert.rejects(control.read(), { problem: 'wrong-session' })
})

test('only exact selected bindings, uncached records and strong matching ETags are reviewable', async () => {
  const valid = reviewed(record())
  const incorrect = [
    ...['1', '"01"', '"2"', 'W/"1"', '"1", "1"', '"1" ', '*', undefined].map((etag) => ({
      ...valid,
      etag,
    })),
    ...[undefined, 'private', 'public, no-store', 'no-store, no-store'].map((cacheControl) => ({
      ...valid,
      cacheControl,
    })),
    ...[
      { device_id: ids[8] },
      { device_version: 1 },
      { identity_id: ids[12] },
      { identity_version: 1 },
      { host: 'ssh.example.invalid' },
      { port: 23 },
    ].map((change) => reviewed(record('pending', 1, { target: { ...profile, ...change } }))),
  ]
  for (const reply of incorrect) {
    let next = reply
    const { client } = await session((r) => (r.path === keyPath ? next : undefined))
    const control = client.hostKeys(host.id)
    await assert.rejects(control.read())
    next = missing
    await assert.rejects(control.read(), { problem: 'conflict' })
  }
})

test('a remembered record cannot become optional, regress or change at the same revision', async () => {
  let now = reviewed(record('changed', 9))
  const { client, calls } = await session((r) => (r.path === keyPath ? now : undefined))
  const control = client.hostKeys(host.id)
  const shown = await control.read()
  assert.ok(Object.isFrozen(shown.previous))
  for (const reply of [
    missing,
    reviewed(record('trusted', 8)),
    reviewed(record('trusted', 9)),
    reviewed(record('changed', 9, { previous: { ...previous, port: 23 } })),
    reviewed(
      record('changed', 9, { target: { ...profile, fingerprint: 'SHA256:' + 'C'.repeat(42) + 'E' } }),
    ),
  ]) {
    now = reply
    await assert.rejects(control.read(), { problem: 'conflict' })
    await assert.rejects(control.decide(shown, 'confirm'))
  }
  control.close()
  await client.load()
  now = missing
  await assert.rejects(
    client.authority(host.id).issue(initial, () => true),
    { problem: 'conflict' },
  )
  assert.ok(!calls.some((r) => r.method !== 'GET'))
})

test('legacy absence requires an exact error and an independent capability', async () => {
  for (const bad of [
    response({}, 404),
    response({ error: { code: 'not_found', reason: 0 } }, 404),
    { status: 404, body: '{"error":{"code":"X","code":"not_found"}}' },
    response({}, 500),
  ]) {
    const { client, calls } = await session((r) => (r.path === keyPath ? bad : undefined))
    await assert.rejects(client.authority(host.id).issue(initial, () => true))
    assert.ok(!calls.some((r) => r.method !== 'GET'))
  }
  const { client } = await session((r) =>
    r.path.endsWith('/sessions/capabilities') ? response({ items: [] }) : undefined,
  )
  assert.throws(() => client.authority(host.id))
  assert.equal(await client.hostKeys(host.id).read(), null)
})

test('decisions use the current object once, bind the complete target and never auto-connect', async () => {
  for (const state of ['pending', 'changed', 'revoked', 'trusted']) {
    const action = state === 'trusted' ? 'revoke' : 'confirm'
    const ready = record(action === 'confirm' ? 'trusted' : 'revoked', 23)
    const { client, calls } = await session((r) =>
      r.path === keyPath ? reviewed(r.method === 'GET' ? record(state, 22) : ready) : undefined,
    )
    const keys = client.hostKeys(host.id)
    const shown = await keys.read()
    await assert.rejects(keys.decide({ ...shown }, action))
    await assert.rejects(keys.decide(shown, action === 'revoke' ? 'confirm' : 'revoke'))
    const [a, b] = await Promise.allSettled([keys.decide(shown, action), keys.decide(shown, action)])
    assert.deepEqual(a.value, ready)
    assert.equal(b.status, 'rejected')
    await assert.rejects(keys.decide(shown, action))
    await assert.rejects(keys.decide(a.value, action === 'revoke' ? 'confirm' : 'revoke'))
    const writes = calls.filter((r) => r.method !== 'GET')
    assert.equal(writes.length, 1)
    const request = writes[0]
    assert.equal(request.path, keyPath)
    assert.equal(request.method, 'PUT')
    assert.deepEqual(request.headers, {
      'If-Match': '"22"',
      'X-CSRF-Token': user.csrf_token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    })
    assert.deepEqual(JSON.parse(request.body), { action, target: profile })
    assert.throws(() => client.authority(host.id))
  }
})
test('exhaustion or stale preconditions never wrap or repeat the PUT', async () => {
  for (const status of [404, 409, 412, 428, 400, 500]) {
    const { client, calls } = await session((r) =>
      r.path === keyPath
        ? r.method === 'GET'
          ? reviewed(record())
          : response({}, status)
        : undefined,
    )
    const control = client.hostKeys(host.id)
    const seen = await control.read()
    await assert.rejects(control.decide(seen, 'confirm'), {
      problem: status === 400 ? 'invalid' : status === 500 ? 'uncertain' : 'conflict',
    })
    await assert.rejects(control.decide(seen, 'confirm'))
    assert.equal(calls.filter((r) => r.method === 'PUT').length, 1)
  }
  const { client, calls } = await session((r) =>
    r.path === keyPath ? reviewed(record('pending', Number.MAX_SAFE_INTEGER)) : undefined,
  )
  const control = client.hostKeys(host.id)
  await assert.rejects(control.decide(await control.read(), 'confirm'), { problem: 'conflict' })
  assert.ok(!calls.some((r) => r.method === 'PUT'))
})
test('uncertain delivery or malformed acknowledgment requires explicit reconciliation', async () => {
  const next = record('trusted', 2)
  for (const ack of [
    null,
    { ...reviewed(next), etag: '"1"' },
    reviewed(record('trusted', 3)),
    reviewed(record('pending', 2)),
    reviewed({ ...next, target: previous }),
    reviewed({ ...next, previous }),
  ]) {
    let saved = false
    const { client, calls } = await session((r) => {
      if (r.path !== keyPath) return
      if (r.method === 'GET') return reviewed(saved ? next : record())
      saved = true
      if (!ack) throw Error('lost response')
      return ack
    })
    const keys = client.hostKeys(host.id)
    const shown = await keys.read()
    await assert.rejects(keys.decide(shown, 'confirm'), { problem: 'uncertain' })
    await assert.rejects(keys.decide(shown, 'confirm'))
    keys.close()
    await client.load()
    await assert.rejects(
      client.authority(host.id).issue(initial, () => true),
      { problem: 'uncertain' },
    )
    const fresh = client.hostKeys(host.id)
    assert.deepEqual(await fresh.read(), next)
    fresh.close()
    assert.equal(calls.filter((r) => r.method !== 'GET').length, 1)
    await client.load()
    assert.deepEqual(await client.authority(host.id).issue(initial, () => true), grant)
  }
})
test('account rotation during either GET or PUT, lost CSRF and stale completions invalidate controls', async () => {
  for (const phase of ['before', 'after', 'during', '401', '403']) {
    let rotated = false
    const { client, invalidated, calls } = await session((r) => {
      if (r.path.endsWith('/auth/me') && rotated)
        return response({ ...user, csrf_token: 'b'.repeat(43) })
      if (r.path !== keyPath) return
      if (phase === '401' || phase === '403') return response({}, Number(phase))
      if (r.method === 'GET') {
        if (phase === 'during') rotated = true
        return reviewed(record())
      }
      if (phase === 'after') rotated = true
      return reviewed(record('trusted', 2))
    })
    const keys = client.hostKeys(host.id)
    if (phase === 'after' || phase === 'before') {
      const shown = await keys.read()
      if (phase === 'before') rotated = true
      await assert.rejects(keys.decide(shown, 'confirm'), { problem: 'wrong-session' })
    } else await assert.rejects(keys.read(), { problem: 'wrong-session' })
    assert.equal(invalidated(), 1)
    assert.equal(calls.filter((r) => r.method === 'PUT').length, phase === 'after' ? 1 : 0)
  }
  const pending = waitable()
  const { client } = await session((r) => (r.path === keyPath ? pending.promise : undefined))
  const controls = client.hostKeys(host.id)
  const delayed = controls.read()
  await tick()
  controls.close()
  await client.load()
  pending.resolve(reviewed(record()))
  await assert.rejects(delayed, { problem: 'wrong-session' })
})
test('explicit terminal and file access check only the requested host and never issue when untrusted', async () => {
  for (const state of ['pending', 'changed', 'revoked', 'trusted']) {
    const answer = reviewed(record(state, 3))
    const { client, calls } = await session((r) => (r.path === keyPath ? answer : undefined))
    const file = await files((path) => ('/api/v1/' + path === keyPath ? answer : undefined))
    assert.ok(!file.calls.some((r) => r.path === keyPath))
    const start = client.authority(host.id).issue(initial, () => true)
    if (state === 'trusted') {
      await start
      const intent = await file.control.prepare(make('list', ''))
      await intent.issue()
    } else {
      await assert.rejects(start, { problem: 'denied' })
      await assert.rejects(file.control.prepare(make('list', '')), { problem: 'denied' })
    }
    for (const stream of [calls, file.calls]) {
      assert.equal(stream.filter((r) => r.path === keyPath).length, 1)
      assert.equal(stream.filter((r) => r.method === 'POST').length, state === 'trusted' ? 1 : 0)
    }
  }
})
test('a later withdrawal blocks a prepared or unconsumed file operation', async () => {
  for (const released of [false, true]) {
    let answer = reviewed(record('trusted', 2))
    const { control, calls } = await files((path) =>
      '/api/v1/' + path === keyPath ? answer : undefined,
    )
    const intent = await control.prepare(make('list', ''))
    if (released) await intent.issue()
    answer = reviewed(record('revoked', 3))
    await assert.rejects(control.prepare(make('list', '')), { problem: 'denied' })
    if (released) assert.throws(() => intent.consume(Date.now()), { problem: 'denied' })
    else await assert.rejects(intent.issue(), { problem: 'denied' })
    assert.equal(calls.filter((r) => r.method === 'POST').length, released ? 1 : 0)
  }
})
test('a newer observation during ticket issuance discards and releases the stale terminal grant', async () => {
  for (const changed of ['revoked', 'trusted']) {
    const pending = waitable()
    let now = reviewed(record('trusted', 2))
    const { client, calls } = await session((r) => {
      if (r.path === keyPath) return now
      if (r.path === '/api/v1/sessions') return pending.promise
    })
    const authority = client.authority(host.id)
    const delivery = authority.issue(initial, () => true)
    await tick()
    assert.equal(calls.at(-1).path, '/api/v1/sessions')
    now = reviewed(record(changed, 3, { target: previous }))
    await assert.rejects(
      authority.issue(initial, () => true),
      { problem: changed === 'revoked' ? 'denied' : 'conflict' },
    )
    pending.resolve(response(grant, 201))
    await assert.rejects(delivery, { problem: 'denied' })
    assert.deepEqual(
      calls.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path]),
      [
        ['POST', '/api/v1/sessions'],
        ['DELETE', '/api/v1/sessions/' + grant.session_id],
      ],
    )
  }
})
test('a contradictory answer invalidates an already prepared file intent and cannot roll back', async () => {
  for (const contradict of [
    missing,
    reviewed(record('trusted', 1)),
    reviewed(record('trusted', 2, { target: previous })),
    reviewed(record('trusted', 3, { target: { ...profile, identity_version: 9 } })),
  ]) {
    let answer = reviewed(record('trusted', 2))
    const { client, control, calls } = await files((path) =>
      '/api/v1/' + path === keyPath ? answer : undefined,
    )
    const intent = await control.prepare(make('list', ''))
    answer = contradict
    await assert.rejects(control.prepare(make('list', '')), { problem: 'conflict' })
    await assert.rejects(intent.issue(), { problem: 'denied' })
    assert.ok(!calls.some((r) => r.method === 'POST'))
    const selected = client.hostKeys(host.id)
    answer = reviewed(record('trusted', 2))
    if (contradict.etag === '"3"') await assert.rejects(selected.read(), { problem: 'conflict' })
    else assert.deepEqual(await selected.read(), record('trusted', 2))
  }
})
test('an observation cannot finish out of order and clear a newer withdrawal', async () => {
  let now = reviewed(record('trusted', 1))
  const late = waitable()
  let count = 0
  let delay = false
  const { client, calls } = await session((r) => {
    if (r.path === keyPath) {
      if (++count === 2) delay = true
      return now
    }
    if (r.path.endsWith('/auth/me') && delay) {
      delay = false
      return late.promise
    }
  })
  const auth = client.authority(host.id)
  await auth.issue(initial, () => true)
  const earlier = auth.issue(initial, () => true)
  await tick()
  now = reviewed(record('revoked', 2))
  await assert.rejects(
    auth.issue(initial, () => true),
    { problem: 'denied' },
  )
  late.resolve(response(user))
  await assert.rejects(earlier, { problem: 'conflict' })
  await assert.rejects(
    auth.issue(initial, () => true),
    { problem: 'denied' },
  )
  assert.equal(calls.filter((r) => r.method === 'POST').length, 1)
})
