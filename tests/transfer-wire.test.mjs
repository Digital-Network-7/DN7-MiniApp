import assert from 'node:assert/strict'
import test from 'node:test'
import vectors from './fixtures/transfer-v1.json' with { type: 'json' }
import wire from '../dist/core/transfer/wire.js'
import { transferPolicy, validFileOrigin } from '../scripts/destinations.mjs'
import {
  grant,
  make,
  record,
  accountOrigin,
  fileOrigin,
  policy,
  catalog,
  target,
} from './transfer-fixture.mjs'
import { utc, ids } from './shared.mjs'

test('the 65 pinned Transfer V1 client fixtures retain their original JSON bytes', () => {
  assert.equal(vectors.commit, '12da7398aea001292abe93f75ab0083bfd73b5245c8cf801a5679318409367a4')
  assert.equal(vectors.cases.length, 65)
  for (const { kind, role, name, raw } of vectors.cases) {
    const run = () => wire[role](raw, policy)
    if (kind === 'invalid') assert.throws(run, name)
    else {
      assert.equal(kind, 'valid')
      assert.deepEqual(run(), JSON.parse(raw), name)
    }
  }
})

test('path checks operate on exact UTF-8 names, preserve percent and never follow links', () => {
  const full = '中'.repeat(85)
  assert.equal(wire.component(full), full)
  assert.equal(wire.append('目录', '%2f'), '目录/%2f')
  const segments = Array(32).fill('分').join('/')
  assert.equal(wire.path(segments), segments)
  assert.throws(() => wire.append(segments, 'item'))
  const fullPath = Array(5).fill('A'.repeat(204)).join('/')
  assert.equal(wire.path(fullPath), fullPath)
  for (const bad of [
    '',
    '..',
    '.',
    'x/y',
    'x\\y',
    '.dn7-upload-0',
    'a\x00',
    '\u0080',
    '\u202d',
    '\ufeff',
    '\ud800',
    full + 'a',
  ]) {
    assert.throws(() => wire.append('', bad))
  }
  for (const bad of [fullPath + 'x', 'x/', '/x', 'a//b', 'a/../z'])
    assert.throws(() => wire.path(bad))
  const raw = (entries) => JSON.stringify({ transfer_id: ids[12], entries })
  const links = Array.from({ length: 1024 }, (_, i) => ({ kind: 'link', name: 'name' + i }))
  const listing = wire.listing(raw(links))
  assert.equal(listing.entries[0].kind, 'link')
  assert.ok(Object.isFrozen(listing.entries[0]))
  assert.throws(() => wire.listing(raw([...links, { kind: 'other', name: 'x' }])))
  assert.throws(() => wire.listing(raw(links.map((e) => ({ ...e, name: e.name + 'z'.repeat(245) })))))
  for (const entry of [
    { name: 'link', kind: 'link', bytes: '0' },
    { name: 'x', kind: 'file' },
    { name: 'new', kind: 'other', path: '/root' },
  ]) {
    assert.throws(() => wire.listing(raw([entry])))
  }
})

test('only canonical, separately trusted HTTPS origins may receive a single-use bearer', () => {
  for (const bad of [
    accountOrigin,
    accountOrigin + ':8000',
    fileOrigin + '/',
    fileOrigin + '?',
    fileOrigin + '#',
    'https://0x7f000001',
    'https://[::ffff:0:1]',
    'https://files.example.invalid:443',
    'http://files.example.invalid',
  ]) {
    assert.throws(() => transferPolicy(accountOrigin, [bad]))
  }
  assert.ok(validFileOrigin('https://[::ffff:1:2:3]'))
  assert.throws(() => transferPolicy(accountOrigin, [fileOrigin, fileOrigin]))
  assert.ok(!transferPolicy(accountOrigin, []).permits(fileOrigin))
  const request = wire.create(JSON.stringify(make('download')))
  const issued = wire.issued(JSON.stringify(grant('download')), policy)
  const run = (data, now = utc, allow = policy) => wire.destination(request, target, allow, data, now)
  run(issued)
  for (const now of [utc + 30_000, utc + 30_001, NaN, -1]) assert.throws(() => run(issued, now))
  for (const patch of [
    { operation: 'list' },
    { transfer_id: ids[9] },
    { relay_url: issued.relay_url.replace('files', 'alien') },
  ]) {
    assert.throws(() => run({ ...issued, ...patch }))
  }
  assert.throws(() => run(issued, utc, transferPolicy(accountOrigin, [])))
})

test('file capability is separate from SSH and requires both current revisions and the configured host', () => {
  const read = (...items) => wire.targets(JSON.stringify({ items }), catalog, policy)
  const [resolved] = read(target)
  assert.deepEqual(resolved, target)
  assert.ok(Object.isFrozen(resolved.operations))
  for (const ignored of [
    { device_id: ids[15] },
    { identity_id: ids[15] },
    { identity_version: 17 },
    { device_version: 17 },
    { relay_origin: 'https://other.invalid' },
  ]) {
    assert.deepEqual(read({ ...target, ...ignored }), [])
  }
  assert.throws(() => read(target, target))
  for (const bad of [
    { operations: [] },
    { operations: ['list', 'list'] },
    { operations: ['terminal'] },
    { relay_origin: 'http://relay.invalid' },
    { max_bytes: 1 },
    { device_version: 0 },
    { unexpected: 'field' },
  ])
    assert.throws(() => read({ ...target, ...bad }))
  wire.allowed(make('upload', 'empty', '0'), resolved, policy)
  assert.throws(() => wire.allowed(make('upload', 'large', '1048577'), resolved, policy))
  assert.throws(() => wire.allowed(make('upload'), { ...resolved, operations: ['download'] }, policy))
  assert.throws(() => wire.allowed({ ...make('list'), device_id: ids[3] }, resolved, policy))
})

test('authority status cannot invent progress or repeat a commit at an older sequence', () => {
  const upload = wire.create(JSON.stringify(make('upload')))
  const uploading = (...args) => record('upload', ...args)
  const read = (data, previous) =>
    wire.correlate(wire.status(JSON.stringify(data)), upload, ids[12], target.max_bytes, previous)
  const start = read(uploading('streaming', '0', '1'))
  const current = read(uploading('streaming', '2', '3'), start)
  const committing = read(uploading('committing', '5', '4'), current)
  const interrupted = read({ ...uploading('uncertain', '5', '4'), cleanup_pending: true }, committing)
  assert.equal(read(uploading('succeeded', '5', '5'), interrupted).phase, 'succeeded')
  assert.equal(read(uploading('failed', '2', '3'), current).phase, 'failed')
  assert.equal(read(uploading('cancelled', '2', '3'), current).phase, 'cancelled')
  for (const invalid of [
    uploading('streaming', '1', '4'),
    uploading('streaming', '3', '3'),
    uploading('streaming', '2', '2'),
    uploading('succeeded', '5', '3'),
    uploading('uncertain', '2', '4'),
    uploading('streaming', '6', '4'),
    { ...current, cleanup_pending: true },
    { ...current, transfer_id: ids[3] },
    record('download', 'streaming', '2', '3'),
  ])
    assert.throws(() => read(invalid, current))
  for (const invalid of [
    uploading('succeeded', '5', '4'),
    uploading('committing', '5', '5'),
    uploading('streaming', '5', '5'),
    uploading('cancelled', '5', '6'),
  ])
    assert.throws(() => read(invalid, interrupted))
  const done = read(uploading('succeeded', '5', '5'), committing)
  assert.throws(() => read(uploading('failed', '5', '6'), done))
  for (const data of [
    uploading('pending', '1'),
    uploading('pending', '0', '1'),
    uploading('succeeded', '0', '2'),
    { ...start, cleanup_pending: true },
    record('list', 'succeeded', '1', '2'),
    record('download', 'committing', '0', '2'),
    { ...uploading('failed'), cleanup_pending: true },
  ])
    assert.throws(() => wire.status(JSON.stringify(data)))
  assert.ok(wire.atMost('9007199254740992', '9007199254740993'))
  assert.ok(!wire.atMost('9007199254740993', '9007199254740992'))
})

test('directory entries have their own raw UTF-8 byte limit inside the response', () => {
  const entry = JSON.stringify({ name: '目录{中}"', kind: 'directory' })
  const pad = ' '.repeat(16384 - Buffer.byteLength(entry))
  const prefix = '{"entries":[ {"name":"other","kind":"link"}, '
  const suffix = ' ],"transfer_id":"' + ids[12] + '"}'
  const raw = prefix + entry.slice(0, -1) + pad + '}' + suffix
  const whole = raw + ' '.repeat(262144 - Buffer.byteLength(raw))
  assert.equal(wire.listing(whole).entries.length, 2)
  assert.throws(() => wire.listing(whole + ' '))
  assert.throws(() => wire.listing(prefix + entry.slice(0, -1) + pad + ' }' + suffix))
})
