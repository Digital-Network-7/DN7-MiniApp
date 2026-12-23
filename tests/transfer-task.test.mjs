import test from 'node:test'
import assert from 'node:assert/strict'
import tasks from '../dist/core/transfer/task.js'
import { clock, ids, waitable, tick } from './shared.mjs'
import { grant, make, peer, record, result } from './transfer-fixture.mjs'

const body = Buffer.from('hello')
const name = 'unique-private-input'
const entries = [{ kind: 'file', name, bytes: '5' }]
const outcome = (op) =>
  record(op, 'succeeded', op === 'list' ? '0' : '5', op === 'upload' ? '3' : '2')
function reader(...chunks) {
  return {
    closed: 0,
    async read() {
      return chunks.shift() ?? null
    },
    close() {
      this.closed++
    },
  }
}
function json(value) {
  const bytes = Buffer.from(JSON.stringify(value))
  return Object.assign(reader(bytes), {
    status: 200,
    redirected: false,
    headers: [
      ['Content-Length', String(bytes.length)],
      ['Content-Type', 'application/json'],
    ],
  })
}
function content(bytes = body, size = '5') {
  return Object.assign(reader(bytes), {
    status: 200,
    redirected: false,
    headers: [
      ['Content-Length', size],
      ['Content-Type', 'application/octet-stream'],
      ['X-DN7-Transfer-Id', ids[12]],
    ],
  })
}
async function drain(req) {
  const data = []
  for (;;) {
    const part = await req.read()
    if (!part) break
    data.push(part)
  }
  return Buffer.concat(data)
}
function blocked(stop) {
  return new Promise((_, reject) => stop.listen(() => reject(new Error('private transport detail'))))
}
async function runbook(
  operation,
  {
    control,
    send,
    stage = {},
    source = reader(body),
    update,
    bytes = '5',
    displayClock = clock(),
  } = {},
) {
  const session = await peer((path, req) => {
    const reply = control?.(path, req)
    if (reply !== undefined) return reply
    if (path === 'transfers/' + ids[12]) {
      return result(req.method === 'DELETE' ? record(operation, 'cancelled') : outcome(operation))
    }
  })
  const history = []
  const local = { writes: 0, published: 0, discarded: 0, opened: 0 }
  const payloads = []
  const intent = await session.control.prepare(make(operation, name, bytes))
  const selection =
    operation === 'upload'
      ? { operation, source }
      : operation === 'list'
        ? { operation }
        : {
            operation,
            bytes,
            async open() {
              local.opened++
              return {
                async write(part) {
                  local.writes++
                  assert.deepEqual(Buffer.from(part), body)
                },
                async publish() {
                  local.published++
                  return 'created'
                },
                async discard() {
                  local.discarded++
                },
                ...stage,
              }
            },
          }
  const task = new tasks.Task(
    intent,
    selection,
    async (request, stop) => {
      payloads.push(request)
      if (send) return send(request, stop)
      if (operation === 'list') return json({ transfer_id: ids[12], entries })
      if (operation === 'upload') {
        assert.deepEqual(await drain(request), body)
        return json(outcome('upload'))
      }
      return content()
    },
    displayClock,
    (value) => {
      history.push(value)
      update?.(task, value)
    },
  )
  return { ...session, task, intent, source, local, payloads, history, time: displayClock }
}

test('a task has only one exchange and publishes after complete body plus Server evidence', async () => {
  for (const operation of ['list', 'upload', 'download']) {
    const { task, payloads, local, source, calls, history, time, client } = await runbook(operation)
    const done = await task.run()
    assert.equal(done.phase, 'succeeded')
    assert.equal(done.bytes, operation === 'list' ? '0' : '5')
    assert.equal(done.id, ids[12])
    assert.equal(local.published, operation === 'download' ? 1 : 0)
    assert.equal(local.discarded, 0)
    if (operation === 'upload') assert.equal(source.closed, 1)
    if (operation === 'list') {
      assert.deepEqual(task.directory(), entries)
      client.clear()
      assert.throws(() => task.directory())
    }
    for (const sensitive of [name, grant(operation).ticket, 'private transport detail']) {
      assert.ok(!JSON.stringify(history).includes(sensitive))
    }
    await assert.rejects(task.run())
    assert.equal(payloads.length, 1)
    assert.equal(calls.filter((c) => c.path === '/api/v1/transfers').length, 1)
    assert.equal(time.pending(), 0)
  }
})

test('the authority cannot make a missing or malformed directory or partial download succeed', async () => {
  for (const reply of [
    json({ transfer_id: ids[8], entries }),
    json({ transfer_id: ids[12], entries: [...entries, ...entries] }),
    content(),
  ]) {
    const { task } = await runbook('list', { send: () => reply })
    assert.equal((await task.run()).phase, 'failed')
    assert.throws(() => task.directory())
    assert.equal(reply.closed, 1)
  }
  for (const file of [
    content(body, '4'),
    content(body.subarray(0, 4)),
    content(Buffer.concat([body, body])),
  ]) {
    const { task, local } = await runbook('download', { send: () => file })
    assert.equal((await task.run()).phase, 'failed')
    assert.equal(local.published, 0)
    assert.equal(local.discarded, local.opened)
    assert.equal(file.closed, 1)
  }
  const op = await runbook('download', {
    control(path) {
      if (path === 'transfers/' + ids[12]) return result(record('download', 'succeeded', '4', '2'))
    },
  })
  assert.equal((await op.task.run()).phase, 'failed')
  assert.equal(op.local.discarded, 1)
  assert.equal(op.local.published, 0)
})

test('failed staging, uncertain local publication and cleanup are reported without destructive recovery', async () => {
  const failure = async () => {
    throw Error('private path')
  }
  const write = await runbook('download', { stage: { write: failure, discard: failure } })
  const failed = await write.task.run()
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.localCleanupPending, true)
  assert.equal(write.local.published, 0)
  const lost = await runbook('download', { stage: { publish: failure } })
  assert.equal((await lost.task.run()).phase, 'local-review')
  assert.equal(lost.local.discarded, 1)
  assert.equal((await lost.task.verify()).phase, 'local-review')
  assert.equal(lost.payloads.length, 1)
})

test('the owner can stop input before authorization or while a delayed grant is arriving', async () => {
  const before = await runbook('upload')
  before.task.cancel()
  assert.equal((await before.task.run()).phase, 'cancelled')
  assert.equal(before.source.closed, 1)
  assert.ok(!before.calls.some((c) => c.path === '/api/v1/transfers'))
  const late = waitable()
  const { task, calls, payloads, time } = await runbook('list', {
    control: (path) => (path === 'transfers' ? late.promise : undefined),
  })
  const pending = task.run()
  await tick()
  task.cancel()
  late.resolve(result(grant('list'), 201))
  assert.equal((await pending).phase, 'cancelled')
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1)
  assert.equal(payloads.length, 0)
  assert.equal(time.pending(), 0)
})

test('cancellation sends a single owner request ahead of a slow local write', async () => {
  const writing = waitable()
  const { task, calls, local, time } = await runbook('download', {
    stage: { write: () => writing.promise },
  })
  const pending = task.run()
  await tick()
  task.cancel()
  task.cancel()
  await tick()
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1)
  writing.resolve()
  assert.equal((await pending).phase, 'cancelled')
  assert.equal(local.discarded, 1)
  assert.equal(local.published, 0)
  assert.equal(time.pending(), 0)
})

test('late streaming reports require bounded confirmation and a fresh local publication check', async () => {
  for (const cancel of [true, false]) {
    let calls = 0
    const plan = await runbook('download', {
      control(path, req) {
        if (req.method === 'GET' && path === 'transfers/' + ids[12] && ++calls === 1)
          return result(record('download', 'streaming', '0', '1'))
      },
      update(task, state) {
        if (cancel && state.phase === 'checking') task.cancel()
      },
    })
    const pending = plan.task.run()
    await tick()
    if (!cancel) {
      assert.equal(plan.local.published, 0)
      plan.time.advance(200)
    }
    const end = await pending
    assert.equal(end.phase, cancel ? 'cancelled' : 'succeeded')
    assert.equal(plan.local.published, cancel ? 0 : 1)
    assert.equal(plan.time.pending(), 0)
  }
})

test('inactivity closes the response, never recycles a ticket and cannot turn missing data into success', async () => {
  const { task, time, payloads } = await runbook('download', { send: (_, stop) => blocked(stop) })
  const pending = task.run()
  await tick()
  time.advance(30_000)
  assert.equal((await pending).phase, 'failed')
  assert.equal(time.pending(), 0)
  assert.equal(payloads.length, 1)
})

test('a lost successful PUT is resolved by Server only when the complete input was verified', async () => {
  for (const complete of [true, false]) {
    const { task, payloads, calls } = await runbook('upload', {
      async send(req) {
        if (complete) await drain(req)
        throw new Error('private transport detail')
      },
    })
    const state = await task.run()
    assert.equal(state.phase, complete ? 'succeeded' : 'failed')
    assert.ok(!JSON.stringify(state).includes('private'))
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0)
    assert.equal(payloads.length, 1)
  }
})

test('upload progress counts only confirmed bytes and ends a stalled reply on final evidence', async () => {
  let attempts = 0
  const { task, time, history, payloads } = await runbook('upload', {
    async send(req, stop) {
      await drain(req)
      return blocked(stop)
    },
    control(path) {
      if (path !== 'transfers/' + ids[12]) return
      attempts++
      if (attempts === 1) throw Error('dropped GET')
      if (attempts === 2) return result(record('upload', 'streaming', '3', '2'))
      if (attempts === 3) return result(record('upload', 'committing', '5', '3'))
      return result(record('upload', 'succeeded', '5', '4'))
    },
  })
  const pending = task.run()
  await tick()
  for (const amount of ['0', '3', '5']) {
    time.advance(1500)
    await tick()
    assert.equal(task.state().bytes, amount)
  }
  assert.ok(history.some((v) => v.phase === 'committing'))
  time.advance(1500)
  assert.equal((await pending).phase, 'succeeded')
  assert.equal(payloads.length, 1)
  assert.equal(time.pending(), 0)
})

test('an ambiguous irreversible operation allows only status lookups and retains cleanup evidence', async () => {
  let reads = 0
  const { task, calls, payloads } = await runbook('upload', {
    async send(req) {
      await drain(req)
      throw Error('lost response')
    },
    control(path) {
      if (path === 'transfers/' + ids[12]) {
        reads++
        if (reads === 1)
          return result({ ...record('upload', 'uncertain', '5', '3'), cleanup_pending: true })
        if (reads === 2) throw Error('interrupted read')
        return result(record('upload', 'succeeded', '5', '4'))
      }
    },
  })
  const first = await task.run()
  assert.equal(first.phase, 'uncertain')
  assert.equal(first.cleanupPending, true)
  task.cancel()
  assert.equal((await task.verify()).phase, 'uncertain')
  assert.equal((await task.verify()).phase, 'succeeded')
  assert.equal(payloads.length, 1)
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0)
})

test('scope changes stop ongoing transfers and do not misreport a possibly committed write as failed', async () => {
  const { task, client, time, payloads } = await runbook('upload', {
    async send(req, stop) {
      await drain(req)
      return blocked(stop)
    },
  })
  const pending = task.run()
  await tick()
  client.clear()
  const outcome = await pending
  assert.equal(outcome.phase, 'review')
  assert.equal(outcome.issue, 'wrong-session')
  assert.equal(outcome.id, ids[12])
  assert.equal(time.pending(), 0)
  assert.equal(payloads.length, 1)
})
test('a lost creation can be looked up and cancelled without ever opening a relay connection', async () => {
  const pending = await runbook('upload', {
    control(path) {
      if (path === 'transfers') throw Error('lost creation')
      if (path === 'transfers/status') return result(record('upload', 'pending'))
    },
  })
  const done = await pending.task.run()
  assert.equal(done.phase, 'failed')
  assert.equal(pending.payloads.length, 0)
  assert.equal(pending.source.closed, 1)
  assert.deepEqual(
    pending.calls.slice(-3).map((c) => c.method + ' ' + c.path),
    [
      'POST /api/v1/transfers',
      'POST /api/v1/transfers/status',
      'DELETE /api/v1/transfers/' + ids[12],
    ],
  )
  assert.equal(pending.calls.at(-3).body, pending.calls.at(-2).body)
})

test('a second wrapper must not take over an already reserved file operation or cancel another reader', async () => {
  const current = await runbook('list')
  assert.throws(
    () =>
      new tasks.Task(
        current.intent,
        { operation: 'list' },
        async () => {
          throw Error('unreachable')
        },
        current.time,
      ),
  )
  assert.equal((await current.task.run()).phase, 'succeeded')
  assert.ok(!current.calls.some((req) => req.method === 'DELETE'))
})

test('a confirmed local conflict is distinct from an ambiguous final save', async () => {
  const task = await runbook('download', { stage: { publish: async () => 'exists' } })
  const state = await task.task.run()
  assert.equal(state.phase, 'conflict')
  assert.equal(task.local.discarded, 1)
  assert.equal(state.localCleanupPending, false)
  assert.equal((await task.task.verify()).phase, 'conflict')
})

test('a missing PUT response with failed lookup permits read-only follow-up, never a new mutation', async () => {
  let reads = 0
  const op = await runbook('upload', {
    async send(req) {
      await drain(req)
      throw Error('missing response')
    },
    control(path) {
      if (path === 'transfers/' + ids[12] && ++reads === 1) throw Error('missing status')
    },
  })
  assert.equal((await op.task.run()).phase, 'review')
  op.task.cancel()
  assert.equal((await op.task.verify()).phase, 'succeeded')
  assert.equal(op.calls.filter((req) => req.method === 'DELETE').length, 0)
  assert.equal(op.payloads.length, 1)
})

test('a callback that changes session before the data exchange cannot release a ticket', async () => {
  const op = await runbook('list', {
    update(_, state) {
      if (state.phase === 'streaming') op.client.clear()
    },
  })
  const state = await op.task.run()
  assert.equal(state.phase, 'failed')
  assert.equal(state.issue, 'wrong-session')
  assert.equal(op.payloads.length, 0)
  assert.equal(op.time.pending(), 0)
})

test('local cancellation after the last write prevents publication even if remote delivery was confirmed', async () => {
  let task
  const op = await runbook('download', {
    stage: {
      write: async () => {
        task.cancel()
      },
    },
    control(path) {
      if (path === 'transfers/' + ids[12]) return result(outcome('download'))
    },
  })
  task = op.task
  assert.equal((await task.run()).phase, 'failed')
  assert.equal(op.local.published, 0)
  assert.equal(op.local.discarded, 1)
})
