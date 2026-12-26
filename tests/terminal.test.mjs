import test from 'node:test'
import assert from 'node:assert/strict'
import { clock, ids, initial, grant, endpoint, tick, waitable } from './shared.mjs'
import terminal from '../dist/core/terminal.js'
import binary from '../dist/core/binary.js'

const ready = (overrides = {}) =>
  JSON.stringify({
    v: 1,
    type: 'session.ready',
    request_id: ids[1],
    payload: {
      ...initial,
      session_id: grant.session_id,
      output_window_bytes: binary.WINDOW,
      ...overrides,
    },
  })
const closed = (reason, extra = {}) =>
  JSON.stringify({ v: 1, type: 'session.closed', payload: { reason, ...extra } })
function setup(options = {}) {
  const log = { frames: [], output: [], phases: [], opens: [], closed: 0, revoked: [] }
  const time = clock()
  const connection = {
    listen: (events) => {
      log.events = events
    },
    send: async (frame) => {
      log.frames.push(frame)
      if (options.write) await options.write(frame)
    },
    close: () => {
      log.closed++
    },
  }
  const client = new terminal.Terminal({
    authority: {
      endpoint,
      issue: async () => options.grant ?? grant,
      revoke: async (id) => {
        log.revoked.push(id)
      },
    },
    initial,
    clock: time,
    id: async () => ids[1],
    open: (url) => {
      log.opens.push(url)
      return connection
    },
    present: async (data) => {
      log.output.push(data)
      if (options.render) await options.render(data)
    },
    changed: (s) => log.phases.push(s),
  })
  return { time, client, log }
}
async function active(options) {
  const result = setup(options)
  const { client, log } = result
  await client.start()
  log.events.open()
  await tick()
  log.events.message(ready())
  assert.equal(client.state().kind, 'active')
  return result
}

test('attach uses a one-time text frame and input remains disabled until exact ready', async () => {
  const { client, log } = setup()
  await client.start()
  assert.deepEqual(log.opens, [endpoint])
  assert.throws(() => client.input('first'))
  log.events.open()
  await tick()
  assert.deepEqual(JSON.parse(log.frames[0]), {
    v: 1,
    type: 'session.attach',
    request_id: ids[1],
    payload: { session_id: ids[0], ticket: grant.ticket },
  })
  assert.ok(!JSON.stringify(log.phases).includes(grant.ticket))
  assert.throws(() => client.resize(initial))
  log.events.message(ready({ cols: 99 }))
  assert.equal(client.state().kind, 'failed')
  assert.deepEqual(log.revoked, [grant.session_id])
  assert.equal(log.closed, 1)
})
test('delayed issue and abandoned sockets are released once, with no automatic retry', async () => {
  const deferred = waitable()
  const { client, log, time } = setup({ grant: deferred.promise })
  const task = client.start()
  client.close()
  client.close()
  deferred.resolve(grant)
  await task
  assert.equal(log.opens.length, 0)
  assert.deepEqual(log.revoked, [grant.session_id])
  assert.equal(time.pending(), 0)
  await assert.rejects(client.start())
})
test('stale assignments, insufficient TTL and expired dials cannot attach', async () => {
  for (const g of [
    { ...grant, relay_url: 'wss://unexpected.invalid/ws/v1/terminal' },
    { ...grant, expires_at: '2027-01-01T12:00:00.000Z' },
  ]) {
    const { client, log } = setup({ grant: g })
    await client.start()
    assert.equal(log.opens.length, 0)
    assert.deepEqual(log.revoked, [grant.session_id])
  }
  const { client, log, time } = setup()
  await client.start()
  time.advance(10000)
  log.events.open()
  assert.equal(log.frames.length, 0)
  assert.equal(log.closed, 1)
})
test('input and resize preserve order under backpressure and release on disconnect', async () => {
  const block = waitable()
  const { client, log, time } = await active({
    write: (frame) => (typeof frame === 'string' ? undefined : block.promise),
  })
  client.input(binary.shortcut('interrupt'))
  client.resize({ cols: 60, rows: 30 })
  client.resize({ cols: 66, rows: 33 })
  client.input('中')
  client.resize({ cols: 80, rows: 24 })
  assert.equal(log.frames.length, 2)
  block.resolve()
  await tick()
  assert.deepEqual([...log.frames[1]], [3])
  assert.deepEqual(JSON.parse(log.frames[2]).payload, { cols: 66, rows: 33 })
  assert.equal(binary.decode(log.frames[3]), '中')
  assert.equal(JSON.parse(log.frames[4]).payload.cols, 80)
  log.events.lost()
  log.events.lost()
  assert.equal(log.closed, 1)
  assert.deepEqual(log.revoked, [ids[0]])
  assert.equal(time.pending(), 0)
  assert.throws(() => client.input('must not replay'))
  assert.deepEqual(client.state(), { kind: 'failed', issue: 'interrupted' })
})
test('a blocked paste never partially enters the pending queue', async () => {
  const hold = waitable()
  const { client, log } = await active({
    write: (frame) => (typeof frame === 'string' ? undefined : hold.promise),
  })
  client.input('x'.repeat(binary.INPUT))
  assert.throws(() => client.input('!'))
  assert.equal(log.frames.length, 2)
  client.close()
  hold.resolve()
  await tick()
  assert.equal(log.frames.length, 2)
  assert.deepEqual(log.revoked, [ids[0]])
})
test('native success and output receipts do not immediately clear recent input', async () => {
  const { client, log, time } = await active()
  const line = '中'.repeat(4096) + '\r'
  for (let n = 0; n < 5; n++) {
    client.input(line)
    await tick()
  }
  log.events.message(Uint8Array.of(3))
  await tick()
  time.advance(100)
  await tick()
  assert.equal(JSON.parse(log.frames.at(-1)).type, 'terminal.ack')
  assert.throws(() => client.input(line), { problem: 'overloaded' })
  assert.equal(client.state().kind, 'active')
  client.resize({ cols: 60, rows: 24 })
  await tick()
  assert.equal(JSON.parse(log.frames.at(-1)).type, 'terminal.resize')
  time.advance(3000)
  assert.equal(log.frames.filter((f) => typeof f !== 'string').length, 5)
  client.input('x')
  await tick()
  assert.equal(binary.decode(log.frames.at(-1)), 'x')
  client.close()
  assert.equal(time.pending(), 0)
})
test('retains slow native input until completion and bounds the following burst', async () => {
  const hold = waitable()
  const { client, log, time } = await active({
    write: (frame) => (typeof frame === 'string' ? undefined : hold.promise),
  })
  client.input('x'.repeat(binary.FRAME))
  time.advance(3000)
  hold.resolve()
  await tick()
  time.advance(990)
  client.input('y'.repeat(binary.FRAME))
  await tick()
  assert.throws(() => client.input('!'), { problem: 'overloaded' })
  time.advance(20)
  assert.throws(() => client.input('z'.repeat(binary.FRAME + 1)), { problem: 'overloaded' })
  assert.equal(log.frames.length, 3)
  log.events.lost()
  assert.equal(time.pending(), 0)
})
test('receipt waits for actual display completion then counts raw UTF-8 bytes', async () => {
  const hold = waitable()
  const { client, log, time } = await active({ render: () => hold.promise })
  const original = binary.encode('中文🐈')
  log.events.message(original.slice(0, 2))
  log.events.message(original.slice(2))
  time.advance(1000)
  assert.equal(log.output.length, 1)
  assert.equal(log.frames.length, 1)
  hold.resolve()
  await tick()
  time.advance(99)
  assert.equal(log.frames.length, 1)
  time.advance(1)
  await tick()
  assert.deepEqual(JSON.parse(log.frames[1]).payload, { consumed_bytes: '10' })
  for (let i = 0; i < 2; i++) log.events.message(new Uint8Array(32768))
  await tick()
  assert.equal(JSON.parse(log.frames[2]).payload.consumed_bytes, '65546')
  client.close()
  assert.equal(JSON.parse(log.frames[3]).type, 'session.close')
  assert.equal(time.pending(), 0)
})
test('Relay may use acknowledged bytes before the native send callback returns', async () => {
  for (const ending of ['accepted', 'overflow', 'failed']) {
    const hold = waitable()
    const { client, log, time } = await active({
      write: (frame) =>
        typeof frame === 'string' && JSON.parse(frame).type === 'terminal.ack'
          ? hold.promise
          : undefined,
    })
    const frame = new Uint8Array(binary.FRAME)
    log.events.message(frame)
    log.events.message(frame)
    await tick()
    assert.equal(JSON.parse(log.frames[1]).payload.consumed_bytes, '65536')
    // The peer has our first receipt but local write completion is delayed.
    for (let i = 0; i < 8; i++) log.events.message(frame)
    await tick()
    assert.equal(client.state().kind, 'active')
    assert.equal(log.frames.length, 2)
    if (ending === 'overflow') {
      // Another receipt is queued behind the pending native write. Its
      // credit cannot be spent until it is actually passed to the socket.
      log.events.message(Uint8Array.of(1))
      assert.deepEqual(client.state(), { kind: 'failed', issue: 'overloaded' })
    }
    if (ending === 'failed') hold.reject(new Error('send failed'))
    else hold.resolve()
    await tick()
    if (ending === 'accepted') {
      assert.equal(JSON.parse(log.frames[2]).payload.consumed_bytes, '327680')
      assert.equal(client.state().kind, 'active')
      client.close()
    } else {
      if (ending === 'failed')
        assert.deepEqual(client.state(), { kind: 'failed', issue: 'interrupted' })
      assert.equal(log.frames.length, 2)
    }
    assert.deepEqual(log.revoked, [ids[0]])
    assert.equal(time.pending(), 0)
  }
})

test('revoke preempts a blocked presenter and stops stale input immediately', async () => {
  const hold = waitable()
  const { client, log, time } = await active({ render: () => hold.promise })
  for (let i = 0; i < 8; i++) log.events.message(new Uint8Array(binary.FRAME))
  log.events.message(closed('revoked'))
  assert.equal(log.closed, 1)
  assert.deepEqual(client.state(), { kind: 'closed', reason: 'revoked' })
  hold.resolve()
  await tick()
  assert.equal(log.output.length, 1)
  assert.equal(log.frames.length, 1)
  assert.equal(time.pending(), 0)
  assert.deepEqual(log.revoked, [])
})
test('only a normal remote exit can finish already accepted display output', async () => {
  const hold = waitable()
  const { client, log } = await active({ render: () => hold.promise })
  log.events.message(binary.encode('one'))
  log.events.message(binary.encode('two'))
  log.events.message(closed('exit', { exit_code: 17 }))
  log.events.lost()
  assert.equal(client.state().kind, 'closing')
  assert.throws(() => client.input('x'))
  hold.resolve()
  await tick()
  assert.deepEqual(client.state(), { kind: 'closed', reason: 'exit', exitCode: 17 })
  assert.deepEqual(log.output.map(binary.decode), ['one', 'two'])
  assert.deepEqual(log.revoked, [])
})
test('full output window and a stalled native callback are both bounded', async () => {
  for (const overflow of [true, false]) {
    const hold = waitable()
    const { client, log, time } = await active({ render: () => hold.promise })
    for (let i = 0; i < 8; i++) log.events.message(new Uint8Array(binary.FRAME))
    if (overflow) log.events.message(new Uint8Array([0]))
    else time.advance(15000)
    assert.deepEqual(client.state(), { kind: 'failed', issue: 'overloaded' })
    assert.equal(log.closed, 1)
    assert.deepEqual(log.revoked, [ids[0]])
    hold.resolve()
    await tick()
    assert.equal(log.frames.length, 1)
  }
})
test('wrong direction, duplicate ready and fatal future errors fail closed', async () => {
  for (const frame of [
    ready(),
    '{"type":"session.close"}',
    new Uint8Array(binary.FRAME + 1),
    JSON.stringify({
      v: 1,
      type: 'error',
      payload: { code: 'private', fatal: true, retryable: true },
    }),
  ]) {
    const { client, log } = await active()
    log.events.message(frame)
    assert.equal(client.state().kind, 'failed')
    assert.ok(!JSON.stringify(client.state()).includes('private'))
    assert.equal(log.opens.length, 1)
    assert.equal(log.closed, 1)
  }
})

test('closing from the authorization callback starts no timer or network operation', async () => {
  const time = clock()
  const log = []
  const client = new terminal.Terminal({
    initial,
    clock: time,
    id: async () => ids[1],
    open: () => {
      throw Error('unexpected transport')
    },
    authority: {
      endpoint,
      issue: async () => {
        log.push('request')
        return grant
      },
      revoke: async () => {},
    },
    present: async () => {},
    changed: (state) => {
      if (state.kind === 'authorizing') client.close()
    },
  })
  await client.start()
  assert.equal(time.pending(), 0)
  assert.equal(client.state().kind, 'closed')
  assert.deepEqual(log, [])
})

test('a regressing wall clock before attach cannot keep a ticket alive', async () => {
  const { client, time, log } = setup()
  await client.start()
  time.advance(-10)
  log.events.open()
  assert.deepEqual(client.state(), { kind: 'failed', issue: 'clock' })
  assert.equal(log.frames.length, 0)
  assert.equal(time.pending(), 0)
})
