import test from 'node:test'
import assert from 'node:assert/strict'
import port from '../dist/core/transfer/data.js'
import { ids, waitable } from './shared.mjs'
import { grant } from './transfer-fixture.mjs'

const bytes = (...numbers) => new Uint8Array(numbers)
function reader(...parts) {
  return {
    async read() {
      return parts.shift() ?? null
    },
  }
}
function lifetime() {
  return new port.Lifetime(() => {})
}
const valid = [
  ['X-DN7-Transfer-Id', ids[12]],
  ['Content-Length', '5'],
  ['Content-Type', 'application/octet-stream'],
]
test('the data port rejects redirects, duplicate headers, ranges, encoded or unbound responses', () => {
  const read = (patch) =>
    port.inspect({ status: 200, redirected: false, headers: valid, ...patch }, grant('download'))
  assert.equal(read({}), '5')
  for (const bad of [
    { status: 204 },
    { status: 206 },
    { status: 302 },
    { redirected: true },
    { redirected: undefined },
    { headers: valid.slice(1) },
    { headers: [['X-DN7-Transfer-Id', ids[11]], ...valid.slice(1)] },
    { headers: [valid[0], valid[1], ['Content-Type', 'text/plain']] },
    { headers: [valid[0], valid[2], ['Content-Length', '05']] },
  ])
    assert.throws(() => read(bad))
  for (const [name, value] of [
    ['content-LENGTH', '5'],
    ['CONTENT-TYPE', 'application/octet-stream'],
    ['content-range', '0-4/10'],
    ['Content-Encoding', 'identity'],
    ['Location', '/elsewhere'],
    ['Set-Cookie', 'test'],
    ['Transfer-Encoding', 'chunked'],
    ['X-DN7-Transfer-Id', ids[12]],
    ['Bad name', 'x'],
    ['x', 'x\ny'],
  ])
    assert.throws(() => read({ headers: [...valid, [name, value]] }))
  const json = (op, bytes) =>
    port.inspect(
      {
        status: 200,
        redirected: false,
        headers: [
          ['content-type', 'application/json'],
          ['content-length', String(bytes)],
        ],
      },
      grant(op),
    )
  assert.equal(json('list', 262144), '262144')
  assert.throws(() => json('list', 262145))
  assert.throws(() => json('upload', 16385))
})
test('an upload withholds its last chunk until exact EOF and excludes empty or oversized reads', async () => {
  const good = new port.Upload(reader(bytes(1, 2), bytes(3)), '3', lifetime(), () => {})
  await good.prepare()
  assert.deepEqual(await good.read(), bytes(1, 2))
  assert.equal(good.complete, false)
  assert.deepEqual(await good.read(), bytes(3))
  assert.equal(await good.read(), null)
  assert.equal(good.complete, true)
  const empty = new port.Upload(reader(), '0', lifetime(), () => {})
  await empty.prepare()
  assert.equal(await empty.read(), null)
  await assert.rejects(new port.Upload(reader(bytes(42)), '0', lifetime(), () => {}).prepare())
  for (const parts of [
    [],
    [bytes()],
    [bytes(1, 2, 3), bytes(4)],
    [bytes(1, 2, 3, 4)],
    [new Uint8Array(65537)],
  ]) {
    const bad = new port.Upload(reader(...parts), '3', lifetime(), () => {})
    await assert.rejects(bad.read())
    assert.equal(bad.complete, false)
  }
  const short = new port.Upload(reader(bytes(1, 2)), '3', lifetime(), () => {})
  await short.read()
  await assert.rejects(short.read())
})
test('concurrent source reads fail and an interrupted final chunk stays withheld', async () => {
  const blocked = waitable()
  let pulls = 0
  const stop = lifetime()
  const input = new port.Upload(
    { read: () => (++pulls === 1 ? bytes(1) : blocked.promise) },
    '1',
    stop,
    () => {},
  )
  const pending = input.read()
  await assert.rejects(input.read())
  stop.close()
  blocked.resolve(null)
  await assert.rejects(pending)
  assert.equal(input.complete, false)
})
test('strict body reads reject wrong lengths even with valid JSON or split UTF-8', async () => {
  const read = (n, ...body) => port.readJSON(reader(...body), String(n), lifetime(), () => {})
  const q = Buffer.from('"设备"')
  assert.equal(await read(q.length, q.subarray(0, 2), q.subarray(2)), '"设备"')
  for (const size of [q.length + 1, q.length - 1, 262145]) await assert.rejects(read(size, q))
  await assert.rejects(read(1, bytes(0xff)))
  await assert.rejects(read(0, bytes()))
})
test('only transfer credentials enter each approved request and disposal is idempotent', () => {
  const upload = new port.Upload(reader(), '0', lifetime(), () => {})
  const put = port.request(grant('upload'), upload)
  assert.equal(put.method, 'PUT')
  assert.equal(put.headers['Content-Length'], '0')
  assert.equal(put.headers.Authorization, 'Bearer ' + grant('upload').ticket)
  assert.deepEqual(Object.keys(put.headers).sort(), [
    'Accept',
    'Authorization',
    'Content-Length',
    'Content-Type',
  ])
  assert.deepEqual(Object.keys(port.request(grant('download')).headers).sort(), [
    'Accept',
    'Authorization',
  ])
  assert.throws(() => port.request(grant('upload')))
  assert.throws(() => port.request(grant('list'), upload))
  const stop = lifetime()
  let n = 0
  stop.listen(() => {
    throw Error('reader fixture')
  })
  stop.listen(() => n++)
  stop.listen(() => n++)()
  stop.close()
  stop.close()
  assert.equal(n, 1)
  assert.throws(() => stop.check())
  stop.listen(() => n++)
  assert.equal(n, 2)
})
