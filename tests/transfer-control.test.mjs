import { test } from 'node:test'
import assert from 'node:assert/strict'
import { utc, ids, waitable } from './shared.mjs'
import { user } from './catalog.mjs'
import { peer, policy, target, make, result, record, grant } from './transfer-fixture.mjs'

test('independent one-shot grants never attach session credentials to a file intent', async () => {
  const { client, control, calls } = await peer()
  assert.throws(() => client.authority(target.device_id))
  assert.deepEqual(control.targets, [target])
  const current = make('upload')
  const intent = await control.prepare(current)
  current.path = 'changed-after-review'
  assert.throws(() => intent.consume(utc))
  await assert.rejects(intent.verify())
  await assert.rejects(intent.cancel())
  await intent.issue()
  assert.ok(!JSON.stringify(intent).includes('dn7f1_'))
  assert.ok(!JSON.stringify(intent).includes(user.csrf_token))
  assert.equal(calls.at(-1).method, 'POST')
  assert.equal(calls.at(-1).path, '/api/v1/transfers')
  assert.equal(calls.at(-1).headers['Idempotency-Key'], ids[13])
  assert.equal(calls.at(-1).headers['X-CSRF-Token'], user.csrf_token)
  assert.deepEqual(JSON.parse(calls.at(-1).body), make('upload'))
  assert.deepEqual(intent.consume(utc), grant('upload'))
  assert.throws(() => intent.consume(utc))
  await assert.rejects(intent.issue())
  assert.equal(calls.filter((c) => c.path === '/api/v1/transfers').length, 1)
})

test('recovery uses the very same login, idempotency key and body without reissuing a lost ticket', async () => {
  const { control, calls } = await peer((path, req) => {
    if (path === 'transfers') throw new Error('lost issuance fixture')
    if (path === 'transfers/status') return result(record('list', 'pending'))
    if (path === 'transfers/' + ids[12])
      return result(record('list', req.method === 'DELETE' ? 'cancelled' : 'pending'))
  })
  const intent = await control.prepare(make('list', ''))
  await assert.rejects(intent.issue())
  assert.equal(intent.id(), undefined)
  const issued = calls.at(-1)
  const pending = await intent.verify()
  assert.equal(pending.phase, 'pending')
  assert.equal(calls.at(-1).path, '/api/v1/transfers/status')
  assert.equal(calls.at(-1).body, issued.body)
  assert.deepEqual(calls.at(-1).headers, issued.headers)
  assert.throws(() => intent.consume(utc))
  await intent.verify()
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(calls.at(-1).path, '/api/v1/transfers/' + ids[12])
  const [a, b] = await Promise.all([intent.cancel(), intent.cancel()])
  assert.equal(a.phase, 'cancelled')
  assert.equal(b.phase, 'cancelled')
  assert.equal(calls.at(-1).headers['X-CSRF-Token'], user.csrf_token)
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1)
  assert.equal(calls.filter((c) => c.path === '/api/v1/transfers').length, 1)
})

test('a claimed ID in a rejected assignment is never used as a cancellation target', async () => {
  const wrong = grant('upload', ids[15])
  wrong.relay_url = wrong.relay_url.replace('files', 'unknown')
  const { control, calls } = await peer((path) => {
    if (path === 'transfers') return result(wrong, 201)
    if (path === 'transfers/status') return result(record('upload', 'pending'))
    if (path === 'transfers/' + ids[12]) return result(record('upload', 'cancelled'))
  })
  const intent = await control.prepare(make('upload'))
  await assert.rejects(intent.issue(), { problem: 'unapproved' })
  assert.equal(intent.id(), undefined)
  await intent.cancel()
  assert.equal(calls.at(-1).path, '/api/v1/transfers/' + ids[12])
  assert.ok(!calls.some((c) => c.path.includes(ids[15])))
})

test('no recovery on a definitive denial and no cancellation after an uncertain commit', async () => {
  for (const status of [403, 409]) {
    const { control, calls } = await peer((path) =>
      path === 'transfers' ? result(null, status) : undefined,
    )
    const intent = await control.prepare(make('upload'))
    await assert.rejects(intent.issue(), { problem: 'denied' })
    await assert.rejects(intent.cancel())
    await assert.rejects(intent.verify())
    assert.equal(calls.at(-1).path, '/api/v1/transfers')
  }
  const { control, calls } = await peer((path) =>
    path === 'transfers/' + ids[12] ? result(record('upload', 'uncertain', '5', '3')) : undefined,
  )
  const intent = await control.prepare(make('upload'))
  await intent.issue()
  intent.consume(utc)
  const outcome = await intent.verify()
  assert.equal(outcome.phase, 'uncertain')
  assert.equal(await intent.cancel(), outcome)
  assert.ok(!calls.some((c) => c.method === 'DELETE'))
})

test('a concurrent login change or revoked origin invalidates file actions', async () => {
  let changed = false
  const { client, invalidated } = await peer(
    (path) =>
      path === 'auth/me' && changed ? result({ ...user, csrf_token: 'b'.repeat(43) }) : undefined,
    { unopened: true },
  )
  changed = true
  await assert.rejects(client.files(policy), { problem: 'wrong-session' })
  assert.equal(invalidated(), 1)
  const late = waitable()
  const context = await peer((path) => (path === 'transfers' ? late.promise : undefined))
  const intent = await context.control.prepare(make('download'))
  let stopped = 0
  intent.watch(() => {
    throw Error('simulated callback failure')
  })
  intent.watch(() => {
    stopped++
  })
  intent.watch(() => {
    stopped++
  })()
  const response = intent.issue()
  context.client.clear()
  late.resolve(result(grant('download'), 201))
  await assert.rejects(response, { problem: 'wrong-session' })
  assert.equal(stopped, 1)
  assert.throws(() => intent.consume(utc))
  await assert.rejects(context.control.prepare(make('list')))
  await assert.rejects(intent.verify())
  let trusted = true
  const scoped = await peer(undefined, { policy: { ...policy, permits: () => trusted } })
  const active = await scoped.control.prepare(make('download'))
  await active.issue()
  trusted = false
  assert.throws(() => active.consume(utc))
  trusted = true
  assert.throws(() => active.consume(utc))
})

test('a timer boundary or a revision mismatch cannot be overridden by a task', async () => {
  const replaced = await peer((path) =>
    path === 'transfers/capabilities'
      ? result({ items: [{ ...target, identity_version: 9 }] })
      : undefined,
  )
  assert.deepEqual(replaced.control.targets, [])
  await assert.rejects(replaced.control.prepare(make('upload')))
  const { control } = await peer()
  const intent = await control.prepare(make('download'))
  await intent.issue()
  assert.throws(() => intent.consume(utc + 30_000), { problem: 'expired' })
  assert.throws(() => intent.consume(utc))
  await assert.rejects(control.prepare(make('upload', 'remote', '1048577')))
  await assert.rejects(control.prepare({ ...make('list'), device_id: ids[19] }))
})
