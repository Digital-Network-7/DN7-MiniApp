import test from 'node:test'
import assert from 'node:assert/strict'
import { clock, endpoint } from './shared.mjs'
import { bytes, fakeSocket, reply, settings } from './ports.mjs'
import adapter from '../dist/runtime/native.js'

const get = { method: 'GET', path: '/api/v1/auth/me', headers: { Accept: 'application/json' } }

test('native request stays on one origin, accepts bounded JSON and omits server error bodies', async () => {
  let result = reply({ label: '中文' })
  const calls = []
  const time = clock()
  const client = adapter.native(
    {
      request(req) {
        calls.push(req)
        req.success(result)
      },
    },
    settings,
    time,
  )
  assert.deepEqual(await client.http(get), { status: 200, body: '{"label":"中文"}' })
  assert.equal(calls[0].url, settings.origin + get.path)
  assert.equal(calls[0].responseType, 'arraybuffer')
  assert.equal('data' in calls[0], false)
  assert.equal(calls[0].header, get.headers)
  result = reply({ details: 'opaque' }, 403)
  assert.deepEqual(await client.http(get), { status: 403, body: '' })
  for (const bad of [
    reply('redirection', 302),
    reply('bad', 200, {}),
    reply('bad', 200, { 'content-type': 'application/json', 'Content-Type': 'application/json' }),
    { ...reply('bad'), data: Uint8Array.of(192, 128).buffer },
    { ...reply('bad'), data: new ArrayBuffer(512 * 1024 + 1) },
    { ...reply('bad'), data: 'not binary' },
  ]) {
    result = bad
    await assert.rejects(client.http(get), { problem: 'invalid' })
  }
  const count = calls.length
  for (const path of [
    '//other',
    '/api/v1/../redirect',
    '/api/v1/%2F',
    '/api/v1/auth/me#token',
    'https://other.invalid/',
  ]) {
    await assert.rejects(client.http({ ...get, path }), { problem: 'invalid' })
  }
  assert.equal(calls.length, count)
  assert.equal(time.pending(), 0)
})

test('release cancels pending reads and leaves one bounded cancellation request to finish', async () => {
  const calls = []
  const canceled = []
  const time = clock()
  const client = adapter.native(
    {
      request(req) {
        calls.push(req)
        return {
          abort() {
            canceled.push(req.method)
            req.fail()
          },
        }
      },
    },
    settings,
    time,
  )
  const first = client.http(get),
    last = client.http({ ...get, method: 'DELETE' })
  client.release()
  client.release()
  await assert.rejects(first)
  assert.deepEqual(canceled, ['GET'])
  calls[0].success(reply({}))
  assert.equal(time.pending(), 1)
  time.advance(12000)
  await assert.rejects(last)
  assert.deepEqual(canceled, ['GET', 'DELETE'])
  assert.equal(time.pending(), 0)
})

test('request IDs require 16 random bytes from the injected host, with no weak fallback', async () => {
  const time = clock()
  const api = adapter.native({}, settings, time)
  await assert.rejects(api.id(), { problem: 'unavailable' })
  const host = {
    getRandomValues({ success, length }) {
      assert.equal(length, 16)
      success({ randomValues: new ArrayBuffer(16) })
    },
  }
  const client = adapter.native(host, settings, time)
  assert.equal(await client.id(), '00000000-0000-4000-8000-000000000000')
  host.getRandomValues = ({ success }) => success({ randomValues: bytes('bad') })
  await assert.rejects(client.id(), { problem: 'unavailable' })
  let stale
  host.getRandomValues = (options) => {
    stale = options
  }
  const pending = client.id()
  time.advance(5000)
  await assert.rejects(pending, { problem: 'unavailable' })
  stale.success({ randomValues: new ArrayBuffer(16) })
  const pending2 = client.id()
  client.release()
  await assert.rejects(pending2, { problem: 'unavailable' })
  assert.equal(time.pending(), 0)
})

test('socket adapter uses an allowlisted URL, preserves exact binary slices and makes stale events inert', async () => {
  const socket = fakeSocket()
  let options
  const client = adapter.native(
    {
      connectSocket(args) {
        options = args
        return socket.task
      },
    },
    settings,
    clock(),
  )
  assert.throws(() => client.open(endpoint + '?anything'), { problem: 'unapproved' })
  const link = client.open(endpoint)
  const calls = []
  link.listen({
    open: () => calls.push('open'),
    message: (data) => calls.push(data),
    lost: () => calls.push('lost'),
  })
  assert.equal(options.url, endpoint)
  assert.deepEqual(Object.keys(options).sort(), ['fail', 'success', 'timeout', 'url'])
  socket.events.Open({})
  const buffer = Uint8Array.of(11, 22, 33, 44)
  await link.send(buffer.subarray(1, 3))
  assert.deepEqual(new Uint8Array(socket.frames[0]), Uint8Array.of(22, 33))
  socket.events.Message({ data: bytes('ABC') })
  assert.deepEqual(calls, ['open', Uint8Array.of(65, 66, 67)])
  let late
  socket.task.send = (value) => {
    late = value
  }
  const pending = link.send('still pending')
  assert.throws(() => link.send('second'))
  link.close()
  link.close()
  await assert.rejects(pending, { problem: 'interrupted' })
  late.success({})
  socket.events.Message({ data: 'stale' })
  socket.events.Error()
  assert.equal(calls.length, 2)
  assert.deepEqual(socket.closed, [{ code: 1000 }])
  assert.deepEqual(socket.detached.sort(), ['Close', 'Error', 'Message', 'Open'])
})

test('unexpected protocol negotiation, malformed binary or oversized frames close the session', () => {
  for (const anomalous of [
    (e) => e.Open({ header: { 'Sec-WebSocket-Protocol': 'other' } }),
    (e) => e.Open({ header: { 'sec-websocket-extensions': 'other' } }),
    (e) => e.Message({ data: new ArrayBuffer(32769) }),
    (e) => e.Message({ data: 'A'.repeat(16385) }),
    (e) => e.Message({ data: '语'.repeat(5500) }),
    (e) => e.Message(undefined),
    (e) => e.Message({ data: {} }),
  ]) {
    const socket = fakeSocket()
    const link = adapter
      .native({ connectSocket: () => socket.task }, settings, clock())
      .open(endpoint)
    const unexpected = () => assert.fail('unexpected event')
    link.listen({ open: unexpected, message: unexpected, lost: () => link.close() })
    anomalous(socket.events)
    assert.equal(socket.closed.length, 1)
  }
})
