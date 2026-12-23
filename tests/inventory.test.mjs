import assert from 'node:assert/strict'
import test from 'node:test'
import formats from '../dist/core/address.js'
import { ids, initial, tick, waitable } from './shared.mjs'
import { host, identity, user, observed } from './catalog.mjs'
import { peer, response } from './peer.mjs'

function fields({ id, version, ...input }) {
  return input
}
const device = {
  ...fields(host),
  name: 'New name',
  host: 'EXAMPLE.invalid',
  tags: ['Linux, x86', '工作 组'],
}
const account = { ...fields(identity), name: 'New login' }
const idPath = '/api/v1/identities/' + identity.id
const hostPath = '/api/v1/devices/' + host.id
const edits = async (custom) => {
  const p = peer((req) => {
    const result = custom?.(req)
    if (result !== undefined) return result
    if (req.path === idPath || req.path === hostPath) {
      const before = req.path === idPath ? identity : host
      if (req.method === 'GET') return response(before)
      if (req.method === 'PUT')
        return response({ ...before, ...JSON.parse(req.body), version: before.version + 1 })
    }
  })
  await p.client.load()
  const auth = p.client.authority(host.id)
  return {
    ...p,
    auth,
    book: p.client.inventory(),
    writes: () => p.calls.filter((r) => r.method === 'PUT'),
  }
}

test('device addresses are canonicalized without URL or DNS lookups', () => {
  for (const [source, canonical] of [
    ['LAB.Example', 'lab.example'],
    ['192.0.2.1', '192.0.2.1'],
    ['HOST', 'host'],
    ['::', '::'],
    ['0:0:0:0:0:0:0:1', '::1'],
    ['ABCD:0:0:3:0:0:1:2', 'abcd::3:0:0:1:2'],
    ['2001:db8:0:0:0:0:0:0', '2001:db8::'],
    ['::FFFF:c000:0201', '::ffff:192.0.2.1'],
    ['::ffff:192.0.2.1', '::ffff:192.0.2.1'],
    ['::192.0.2.1', '::c000:201'],
    ['fe80:0:1:2:3:4:5:6', 'fe80:0:1:2:3:4:5:6'],
  ])
    assert.equal(formats.address(source), canonical)
  for (const value of [
    '',
    '127.1',
    '127.00.0.1',
    '256.0.0.1',
    'a.1',
    'a.0x',
    'a.0xAf',
    'a..b',
    '-.test',
    'a-.test',
    'a.',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8::',
    '::1::',
    ':::',
    'a:b:',
    '::/0',
    '[::1]',
    '::ffff:127.01.1.1',
    '1.2.3.4::',
    '::1%eth0',
    'a\nb',
    'https://host',
    'other@host',
    'example.invalid:22',
    'a'.repeat(64) + '.b',
    'a.'.repeat(127) + 'bb',
  ])
    assert.throws(() => formats.address(value), value)
})

test('an immutable edit is account scoped, linked, versioned and single-use', async () => {
  const { book, auth, client, writes, calls } = await edits()
  assert.throws(() => client.inventory())
  assert.throws(() => client.authority(host.id))
  await assert.rejects(client.snippets(host.id))
  await assert.rejects(
    auth.issue(initial, () => true),
    { problem: 'wrong-session' },
  )
  assert.throws(() => book.host(observed.device_id), { problem: 'denied' })
  assert.equal(book.linked(identity.id), 1)
  const prior = book.prepare('devices', host.id, { ...device, name: 'Earlier' })
  const draft = structuredClone(device)
  const review = book.prepare('devices', host.id, draft)
  draft.tags.push('late')
  assert.throws(() => review.record.tags.push('late'))
  assert.throws(() => (review.record.host = 'mutated.invalid'))
  await assert.rejects(book.commit(prior))
  await assert.rejects(book.commit({ ...review }))
  const commit = book.commit(review)
  await assert.rejects(book.commit(review))
  await commit
  await assert.rejects(book.commit(review))
  const [put] = writes()
  assert.equal(writes().length, 1)
  assert.equal(put.path, hostPath)
  assert.equal(put.headers['If-Match'], '"2"')
  assert.equal(put.headers['X-CSRF-Token'], user.csrf_token)
  assert.deepEqual(JSON.parse(put.body), { ...device, host: 'example.invalid' })
  assert.equal(calls.filter((r) => r.path === idPath).length, 2)
  book.close()
  assert.throws(() => book.host(host.id), { problem: 'wrong-session' })
  assert.throws(() => client.inventory())
})

test('each prepared identity contains only public metadata', async () => {
  const { book, writes } = await edits()
  const change = book.prepare('identities', identity.id, { ...account, kind: 'password' })
  await book.commit(change)
  const [put] = writes()
  assert.equal(put.path, idPath)
  assert.equal(put.headers['If-Match'], '"3"')
  assert.deepEqual(JSON.parse(put.body), { ...account, kind: 'password' })
})

test('invalid references, secret-shaped properties and no-op changes cannot dispatch', async () => {
  const { book, writes } = await edits()
  for (const fields of [
    { identity_id: ids[16] },
    { identity_id: 1 },
    { password: 'never' },
    { group: '\r' },
    { tags: ['one', 'one '] },
    { tags: [' '] },
    { tags: Array(17).fill('a') },
    { port: 0 },
    { port: '22' },
    { port: 65536 },
    { host: '[::1]' },
    { version: 1 },
    { id: host.id },
  ]) {
    assert.throws(() => book.prepare('devices', host.id, { ...device, ...fields }))
  }
  for (const fields of [
    { password: 'never' },
    { private_key: 'never' },
    { username: 'hello world' },
    { username: ' x' },
    { kind: 'other' },
    { name: ' ' },
    { name: '\u202e' },
  ]) {
    assert.throws(() => book.prepare('identities', identity.id, { ...account, ...fields }))
  }
  assert.throws(() => book.prepare('identities', identity.id, fields(identity)), {
    problem: 'unchanged',
  })
  assert.throws(() => book.prepare('devices', host.id, fields(host)), { problem: 'unchanged' })
  assert.throws(() => book.prepare('../agent', host.id, device))
  assert.equal(writes().length, 0)
})

test('version, reference and owner conflicts retain no overwrite path', async () => {
  for (const status of [404, 409, 412, 428]) {
    const { book, writes } = await edits((req) =>
      req.method === 'PUT' ? response({}, status) : undefined,
    )
    const review = book.prepare('devices', host.id, device)
    await assert.rejects(book.commit(review), { problem: 'conflict' })
    await assert.rejects(book.commit(review))
    await assert.rejects(book.reconcile())
    assert.throws(() => book.prepare('devices', host.id, device))
    assert.equal(writes().length, 1)
  }
  for (const after of [false, true]) {
    let count = 0
    const { book, writes } = await edits((req) => {
      if (req.path === idPath && (!after || ++count === 2))
        return response({ ...identity, version: 4 })
    })
    await assert.rejects(book.commit(book.prepare('devices', host.id, device)), {
      problem: 'conflict',
    })
    assert.equal(writes().length, Number(after))
  }
})

test('only a matching next revision on a GET can resolve an ambiguous write', async () => {
  for (const fail of [
    () => {
      throw Error('lost')
    },
    () => response({}, 503),
    () => response({}),
    () => response({ ...identity, ...account, version: 5 }),
    () => response({ ...identity, ...account, id: ids[8], version: 4 }),
    () => response({ ...identity, ...account, version: 4, password: 'unexpected' }),
  ]) {
    let record = identity
    const { book, writes } = await edits((req) => {
      if (req.method === 'PUT') return fail()
      if (req.path === idPath) return response(record)
    })
    const review = book.prepare('identities', identity.id, account)
    await assert.rejects(book.commit(review), { problem: 'uncertain' })
    await assert.rejects(book.commit(review))
    await assert.rejects(book.reconcile(), { problem: 'uncertain' })
    record = { ...identity, ...account, version: 4 }
    assert.equal(await book.reconcile(), review)
    await assert.rejects(book.reconcile())
    assert.equal(writes().length, 1)
  }
})

test('ambiguous results cannot be attributed to a different revision or different content', async () => {
  for (const current of [
    { ...identity, ...account, version: 5 },
    { ...identity, version: 4 },
    { ...identity, ...account, id: ids[12], version: 4 },
  ]) {
    const { book, writes } = await edits((r) =>
      r.method === 'PUT' ? response({}, 500) : r.path === idPath ? response(current) : undefined,
    )
    await assert.rejects(book.commit(book.prepare('identities', identity.id, account)), {
      problem: 'uncertain',
    })
    await assert.rejects(book.reconcile(), { problem: 'conflict' })
    await assert.rejects(book.reconcile(), { problem: 'closed' })
    assert.equal(writes().length, 1)
  }
})

test('a definite validation refusal permits a corrected draft without a hidden retry', async () => {
  let reject = true
  const { book, writes } = await edits((req) =>
    req.method === 'PUT' && reject ? response({}, 400) : undefined,
  )
  const change = book.prepare('identities', identity.id, account)
  await assert.rejects(book.commit(change), { problem: 'invalid' })
  await assert.rejects(book.commit(change))
  assert.equal(writes().length, 1)
  reject = false
  await book.commit(book.prepare('identities', identity.id, { ...account, name: 'Correct' }))
  assert.equal(writes().length, 2)
})

test('a rotated login, forbidden write and stale scope all prevent edit completion', async () => {
  for (const phase of ['before', 'after', 'forbidden']) {
    let reads = 0
    const { book, writes, invalidated } = await edits((req) => {
      if (phase === 'forbidden' && req.method === 'PUT') return response({}, 403)
      if (req.path.endsWith('/auth/me') && ++reads === (phase === 'before' ? 3 : 4))
        return response({ ...user, csrf_token: 'c'.repeat(43) })
    })
    const change = book.prepare('identities', identity.id, account)
    await assert.rejects(book.commit(change), { problem: 'wrong-session' })
    assert.equal(invalidated(), 1)
    assert.equal(writes().length, phase === 'before' ? 0 : 1)
    assert.throws(() => book.entry(identity.id))
  }
  const pending = waitable()
  const { book, writes } = await edits((req) => (req.path === idPath ? pending.promise : undefined))
  const op = book.commit(book.prepare('devices', host.id, device))
  await tick()
  book.close()
  pending.resolve(response(identity))
  await assert.rejects(op, { problem: 'wrong-session' })
  assert.equal(writes().length, 0)
})
