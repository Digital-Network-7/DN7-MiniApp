import test from 'node:test'
import assert from 'node:assert/strict'
import { ids, initial, grant, endpoint, tick } from './shared.mjs'
import { bytes, reply, settings } from './ports.mjs'
import { user, host, identity, observed, standby, entitlements, saved } from './catalog.mjs'
import runtime from '../dist/runtime/page.js'

import { scenario, select, input, touch } from './scenario.mjs'
async function connect({ page, sockets }) {
  page.open(select(host.id))
  assert.equal(page.data.input, false)
  await tick()
  const socket = sockets.at(-1)
  assert.ok(socket)
  socket.events.Open({})
  await tick()
  const attach = JSON.parse(socket.frames[0])
  assert.equal(attach.type, 'session.attach')
  assert.equal(attach.payload.ticket, grant.ticket)
  assert.equal(page.data.input, false)
  socket.events.Message({
    data: JSON.stringify({
      v: 1,
      type: 'session.ready',
      request_id: attach.request_id,
      payload: { session_id: grant.session_id, ...initial, output_window_bytes: 262144 },
    }),
  })
  assert.equal(page.data.input, true)
  return socket
}

test('disconnected build never invokes the host and never invents account content', async () => {
  const { page, requests, sockets } = scenario({ configured: false })
  await page.onShow()
  page.refresh()
  page.open(select(host.id))
  assert.equal(page.data.stage, 'offline')
  assert.deepEqual(page.data.rows, [])
  page.onUnload()
  assert.equal(requests.length + sockets.length, 0)
})

test('phone workspace filters, pins and pages owned assets without exposing credentials', async () => {
  const { page, requests, sockets, patches } = scenario()
  await page.onShow()
  assert.equal(page.data.stage, 'ready')
  assert.equal(page.data.total, 2)
  assert.equal(page.data.rows[0].kind, 'agent')
  assert.equal(page.data.rows[0].available, false)
  assert.match(page.data.rows[0].detail, /CPU 25.0%/)
  assert.equal(page.data.rows[1].kind, 'ssh')
  assert.equal(page.data.rows[1].available, true)
  assert.doesNotMatch(page.data.rows[1].detail, /CPU|内存|磁盘/)
  page.open(select(observed.device_id))
  page.open(select(ids[10]))
  assert.equal(sockets.length, 0)
  assert.equal(requests.filter((x) => x.method !== 'GET').length, 0)
  page.search(input('linux'))
  assert.equal(page.data.matches, 1)
  page.favorite(select(host.id))
  page.clearSearch()
  page.favorites()
  assert.equal(page.data.rows.length, 1)
  assert.equal(page.data.rows[0].favorite, true)
  page.recent()
  assert.equal(page.data.matches, 0)
  page.recent()
  await connect({ page, sockets })
  const operation = requests.find((r) => r.method === 'POST')
  assert.equal(operation.header['X-CSRF-Token'], user.csrf_token)
  assert.ok(operation.header['Idempotency-Key'])
  assert.deepEqual(JSON.parse(operation.data).terminal, initial)
  for (const value of [user.csrf_token, user.user.email, grant.ticket, endpoint, identity.username]) {
    assert.ok(!JSON.stringify(patches).includes(value))
  }
  page.back()
  page.recent()
  assert.equal(page.data.rows[0].id, host.id)
  assert.equal(page.data.rows[0].recent, true)
  page.onHide()
  assert.deepEqual(page.data.rows, [])
  await page.onShow()
  assert.equal(page.data.rows[0].favorite, false)
  assert.equal(page.data.rows[0].recent, false)
  page.onUnload()
})

test('asset pagination clamps indices and changes immediately with a search', async () => {
  const { page } = scenario({
    respond: (path) =>
      path === 'devices'
        ? reply({
            items: Array.from({ length: 36 }, (_, i) => ({
              ...host,
              id: '10000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
              name: 'item ' + i,
            })),
            next_cursor: null,
          })
        : undefined,
  })
  await page.onShow()
  assert.equal(page.data.pages, 3)
  assert.equal(page.data.rows.length, 18)
  page.next()
  page.next()
  page.next()
  assert.equal(page.data.page, 3)
  assert.equal(page.data.rows.length, 1)
  page.previous()
  assert.equal(page.data.page, 2)
  page.search(input('item 35'))
  assert.equal(page.data.page, 1)
  assert.equal(page.data.matches, 1)
  page.onUnload()
})

test('touch shortcuts and composed UTF-8 text send once, with no local echo or credential in the page after sending', async () => {
  const test = scenario()
  const { page } = test
  await page.onShow()
  const socket = await connect(test)
  assert.equal(page.data.masked, true)
  page.toggleMask()
  assert.equal(page.data.masked, false)
  for (const rejected of ['first\nsecond', 'first\rsecond', 'a\x1bb', 'x'.repeat(4097)]) {
    page.type(input(rejected))
    page.submit()
    assert.equal(page.data.draft, '')
    assert.match(page.data.feedback, /单行文本/)
    assert.equal(socket.frames.length, 1)
  }
  page.type(input('中文🧑‍💻'))
  page.submit()
  assert.equal(page.data.draft, '')
  assert.equal(page.data.display.text, '')
  page.key(touch('ctrl'))
  page.type(input('bad'))
  page.submit()
  assert.match(page.data.feedback, /Ctrl/)
  page.type(input('l'))
  page.submit()
  assert.equal(page.data.ctrl, false)
  for (const key of ['interrupt', 'up', 'tab', 'backspace', 'esc']) page.key(touch(key))
  await tick()
  assert.deepEqual(
    socket.frames.slice(1).map((frame) => Buffer.from(frame).toString()),
    ['中文🧑‍💻\r', '\x0c', '\x03', '\x1b[A', '\t', '\x7f', '\x1b'],
  )
  page.back()
  assert.equal(page.data.masked, true)
  assert.equal(page.data.terminal, false)
  assert.equal(socket.closed.length, 1)
  page.onUnload()
})

test('fast native sends keep a rejected line or Ctrl key for manual review', async () => {
  const test = scenario()
  const { page, time } = test
  await page.onShow()
  const socket = await connect(test)
  for (let i = 0; i < 15; i++) {
    page.type(input('x'.repeat(4096)))
    page.submit()
    await tick()
  }
  const final = 'Y'.repeat(4096)
  page.type(input(final))
  page.submit()
  await tick()
  assert.equal(page.data.draft, final)
  assert.match(page.data.feedback, /未发送/)
  assert.equal(socket.frames.length, 16)
  page.type(input('x'.repeat(4080)))
  page.submit()
  await tick()
  page.key(touch('ctrl'))
  page.type(input('c'))
  page.submit()
  await tick()
  assert.equal(page.data.ctrl, true)
  assert.equal(page.data.draft, 'c')
  assert.match(page.data.feedback, /未发送/)
  assert.doesNotMatch(page.data.feedback, /Ctrl/)
  time.advance(3000)
  assert.equal(socket.frames.length, 17)
  page.submit()
  await tick()
  assert.equal(Buffer.from(socket.frames.at(-1)).toString(), '\x03')
  assert.equal(page.data.draft, '')
  assert.equal(page.data.feedback, '')
  page.onUnload()
  assert.equal(time.pending(), 0)
})
test('a terminal stall can indicate backlog or timeout on either side', async () => {
  const test = scenario()
  const { page } = test
  await page.onShow()
  const socket = await connect(test)
  socket.events.Message({
    data: JSON.stringify({
      v: 1,
      type: 'error',
      payload: { code: 'terminal.slow_consumer', fatal: true, retryable: false },
    }),
  })
  assert.match(page.data.status, /积压.*超时/)
  assert.equal(page.data.input, false)
  page.onUnload()
})
test('cumulative acknowledgments follow native display callbacks, including split UTF-8', async () => {
  const test = scenario({ manual: true })
  const { page, time, rendered } = test
  await page.onShow()
  const socket = await connect(test)
  const text = bytes('中')
  socket.events.Message({ data: text.slice(0, 1) })
  socket.events.Message({ data: text.slice(1) })
  time.advance(100)
  assert.equal(rendered.length, 1)
  assert.equal(socket.frames.length, 1)
  rendered.shift()()
  await tick()
  assert.equal(page.data.display.lines[0], '中')
  time.advance(100)
  await tick()
  assert.equal(JSON.parse(socket.frames[1]).payload.consumed_bytes, '1')
  rendered.shift()()
  await tick()
  time.advance(100)
  await tick()
  assert.deepEqual(JSON.parse(socket.frames[2]), {
    v: 1,
    type: 'terminal.ack',
    payload: { consumed_bytes: '3' },
  })
  page.onUnload()
})

test('backgrounding closes and revokes once, clears drafts and screen, and suppresses pending output and stale events', async () => {
  const test = scenario({ manual: true })
  const { page, time, requests, rendered } = test
  await page.onShow()
  const socket = await connect(test)
  page.type(input('pending'))
  socket.events.Message({ data: bytes('visible') })
  assert.match(page.data.display.text, /visible/)
  runtime.background()
  page.onHide()
  assert.equal(socket.closed.length, 1)
  assert.equal(JSON.parse(socket.frames.at(-1)).type, 'session.close')
  const deleted = requests.filter((r) => r.method === 'DELETE')
  assert.equal(deleted.length, 1)
  assert.equal(deleted[0].url, settings.origin + '/api/v1/sessions/' + grant.session_id)
  assert.equal(deleted[0].header['X-CSRF-Token'], user.csrf_token)
  assert.equal(page.data.display.text + page.data.draft, '')
  assert.equal(page.data.terminal, false)
  assert.equal(page.data.rows.length, 0)
  rendered.shift()()
  socket.events.Message({ data: bytes('stale') })
  socket.events.Close()
  await tick()
  assert.equal(time.pending(), 0)
  await page.onShow()
  assert.equal(page.data.display.text + page.data.draft, '')
  assert.equal(test.sockets.length, 1)
  page.onUnload()
})

test('revocation clears the screen before pending display work can complete', async () => {
  const test = scenario({ manual: true })
  await test.page.onShow()
  const socket = await connect(test)
  test.page.type(input('incomplete'))
  socket.events.Message({ data: bytes('visible') })
  socket.events.Message({
    data: JSON.stringify({ v: 1, type: 'session.closed', payload: { reason: 'revoked' } }),
  })
  test.rendered.shift()()
  await tick()
  assert.equal(test.page.data.input, false)
  assert.match(test.page.data.status, /撤销/)
  assert.equal(test.page.data.display.text + test.page.data.draft, '')
  assert.equal(socket.frames.length, 1)
  assert.equal(socket.closed.length, 1)
  test.page.onUnload()
})

test('lost transport never retries a command, and returning requires a fresh ticket', async () => {
  const test = scenario()
  const { page, requests, sockets } = test
  await page.onShow()
  const first = await connect(test)
  page.type(input('one operation'))
  page.submit()
  first.events.Error()
  first.events.Close()
  await tick()
  assert.equal(page.data.input, false)
  assert.equal(page.data.draft, '')
  assert.equal(first.frames.length, 2)
  assert.equal(requests.filter((r) => r.method === 'DELETE').length, 1)
  assert.equal(sockets.length, 1)
  page.back()
  const second = await connect(test)
  assert.equal(second.frames.length, 1)
  const keys = requests.filter((r) => r.method === 'POST').map((r) => r.header['Idempotency-Key'])
  assert.equal(keys.length, 2)
  assert.notEqual(keys[0], keys[1])
  page.onUnload()
})

test('account expiration during authorization invalidates inventory without creating a socket', async () => {
  const { page, sockets } = scenario({
    respond: (path) => (path === 'sessions' ? reply({}, 401) : undefined),
  })
  await page.onShow()
  page.open(select(host.id))
  await tick()
  assert.equal(page.data.stage, 'expired')
  assert.equal(page.data.terminal, false)
  assert.equal(page.data.rows.length, 0)
  assert.equal(sockets.length, 0)
  page.onUnload()
})

test('late assets cannot cross a page lifecycle, and the unloaded page receives no further updates', async () => {
  let late
  const { page, patches } = scenario({
    respond: (path, req) => {
      if (path === 'devices' && !late) {
        late = req
        return false
      }
    },
  })
  const pending = page.onShow()
  await tick()
  page.onHide()
  await page.onShow()
  assert.equal(page.data.stage, 'ready')
  page.onUnload()
  const expected = patches.length
  late.success(reply({ items: [], next_cursor: null }))
  await pending
  page.refresh()
  page.onShow()
  assert.equal(patches.length, expected)
})
test('membership preserves device context, never starts payment and unsets stale data after five minutes', async () => {
  const { page, time, requests, sockets, patches } = scenario()
  await page.onShow()
  assert.match(page.data.rows[0].detail, /待命就绪/)
  assert.equal(page.data.agentSnapshot, true)
  page.search(input('linux'))
  assert.equal(page.data.agentSnapshot, false)
  await page.personal()
  assert.equal(page.data.personal, 'ready')
  assert.equal(page.data.plan.current, 'Free')
  assert.equal(page.data.plan.currentSpeed, '高速')
  assert.equal(page.data.plan.currentRank, '常规')
  assert.equal(page.data.plan.tiers[2].speed, '极速')
  assert.equal(page.data.plan.tiers[2].priority, '优先')
  assert.ok(requests.every((r) => r.method === 'GET'))
  assert.equal(sockets.length, 0)
  page.open(select(host.id))
  await tick()
  assert.ok(requests.every((r) => r.method === 'GET'))
  for (const secret of [user.user.id, user.csrf_token, user.user.email, standby.agent_id])
    assert.ok(!JSON.stringify(patches).includes(secret))
  time.advance(299999)
  assert.equal(page.data.personal, 'ready')
  time.advance(1)
  assert.equal(page.data.personal, 'stale')
  assert.equal(page.data.plan, null)
  await page.personal()
  page.closePlan()
  assert.equal(page.data.query, 'linux')
  assert.equal(page.data.personal, 'closed')
  assert.equal(page.data.matches, 1)
  assert.equal(page.data.plan, null)
  assert.equal(time.pending(), 0)
  page.onUnload()
})
test('an expiring entitlement or calendar month stops display at its exact deadline', async () => {
  for (const paid of [true, false]) {
    const { page, time } = scenario({
      respond(path) {
        if (!paid) return
        if (path === 'account/membership')
          return reply({ ...entitlements, plan: 'ultra', ends_at: Math.floor(time.now() / 1000) + 1 })
        if (path === 'auth/me') return reply({ ...user, user: { ...user.user, plan: 'ultra' } })
      },
    })
    await page.onShow()
    if (!paid) time.advance(entitlements.period.ends_at * 1000 - time.now() - 1000)
    await page.personal()
    assert.equal(page.data.plan.current, paid ? 'Ultra' : 'Free')
    time.advance(999)
    assert.equal(page.data.personal, 'ready')
    time.advance(1)
    assert.equal(page.data.personal, 'stale')
    assert.equal(page.data.plan, null)
    if (!paid) {
      await page.personal()
      assert.equal(page.data.personal, 'stale')
      assert.equal(page.data.plan, null)
    }
    page.onUnload()
    assert.equal(time.pending(), 0)
  }
})
test('loss of membership data retains devices, loss of login clears the entire page', async () => {
  let status = 503
  const { page, time } = scenario({
    respond(path) {
      if (path === 'account/membership') return reply(null, status)
      if (path === 'agent/routes') return reply({ items: [{ ...standby, agent_id: ids[8] }] })
    },
  })
  await page.onShow()
  assert.match(page.data.rows[0].detail, /待命未确认/)
  await page.personal()
  assert.equal(page.data.personal, 'failed')
  assert.equal(page.data.plan, null)
  page.closePlan()
  assert.equal(page.data.total, 2)
  status = 401
  await page.personal()
  assert.equal(page.data.stage, 'expired')
  assert.equal(page.data.personal, 'closed')
  assert.equal(page.data.plan, null)
  assert.deepEqual(page.data.rows, [])
  assert.equal(time.pending(), 0)
  page.onUnload()
})
test('late membership replies cannot repopulate a closed view or a new page generation', async () => {
  for (const hide of [true, false]) {
    let blocked
    const { page, time } = scenario({
      respond(path, req) {
        if (path === 'account/membership' && !blocked) {
          blocked = req
          return false
        }
      },
    })
    await page.onShow()
    const pending = page.personal()
    assert.equal(page.data.personal, 'loading')
    if (hide) {
      page.onHide()
      await page.onShow()
    } else page.closePlan()
    blocked.success(reply(entitlements))
    await pending
    assert.equal(page.data.personal, 'closed')
    assert.equal(page.data.plan, null)
    assert.equal(time.pending(), 0)
    await page.personal()
    assert.equal(page.data.personal, 'ready')
    page.onHide()
    assert.equal(page.data.plan, null)
    assert.equal(time.pending(), 0)
    page.onUnload()
  }
})
async function commands(handler) {
  const items = Array.from({ length: 9 }, (_, i) => saved(i))
  const test = scenario({
    respond(path, req) {
      const result = handler?.(path, req)
      if (result !== undefined) return result
      if (path === 'snippets') return reply({ items, next_cursor: null })
      if (path.startsWith('snippets/')) return reply(items.find((x) => path === 'snippets/' + x.id))
    },
  })
  await test.page.onShow()
  const socket = await connect(test)
  return { ...test, socket }
}

test('the snippet selector publishes eight names at a time and fills only after explicit version review', async () => {
  const { page, socket, patches, requests } = await commands()
  await page.showSnippets()
  assert.equal(page.data.snippets.rows.length, 8)
  assert.ok(!JSON.stringify(patches).includes('Example'))
  page.reviewSnippet(select(saved(8).id))
  assert.equal(page.data.snippets.phase, 'ready')
  page.nextSnippets()
  assert.equal(page.data.snippets.rows[0].id, saved(8).id)
  page.previousSnippets()
  page.searchSnippets(input('指令 5'))
  assert.equal(page.data.snippets.matches, 1)
  page.reviewSnippet(select(saved(5).id))
  const preview = page.data.snippets.preview
  assert.equal(preview.command, saved(5).command)
  assert.equal(preview.target.address, '[2001:db8::1]:22')
  assert.equal(preview.target.identity, identity.name)
  assert.ok(!JSON.stringify(patches).includes(identity.username))
  page.type(input('stale keystroke'))
  page.submit()
  page.key(touch('interrupt'))
  assert.equal(page.data.draft, '')
  await page.fillSnippet(select('other'))
  assert.equal(page.data.draft, '')
  await Promise.all([
    page.fillSnippet(select(preview.nonce)),
    page.fillSnippet(select(preview.nonce)),
  ])
  assert.equal(requests.filter((r) => r.url.includes('/snippets/')).length, 1)
  assert.equal(page.data.snippets, null)
  assert.equal(page.data.draft, saved(5).command)
  assert.equal(socket.frames.length, 1)
  await page.showSnippets()
  assert.equal(page.data.snippets, null)
  assert.equal(page.data.draft, saved(5).command)
  page.submit()
  await tick()
  assert.equal(Buffer.from(socket.frames[1]).toString(), saved(5).command + '\r')
  page.onUnload()
})

test('a stale preview, a changed command or a mismatched record never fills or sends input', async () => {
  for (const patch of [
    { version: 2 },
    { name: 'updated' },
    { command: 'different' },
    { id: saved(2).id },
  ]) {
    const { page, socket, time } = await commands((path) =>
      path === 'snippets/' + saved(1).id ? reply({ ...saved(1), ...patch }) : undefined,
    )
    await page.showSnippets()
    page.reviewSnippet(select(saved(1).id))
    const old = page.data.snippets.preview.nonce
    time.advance(30_000)
    assert.equal(page.data.snippets.phase, 'stale')
    assert.equal(page.data.snippets.preview, null)
    await page.showSnippets()
    page.reviewSnippet(select(saved(1).id))
    await page.fillSnippet(select(old))
    assert.equal(page.data.snippets.phase, 'review')
    await page.fillSnippet(select(page.data.snippets.preview.nonce))
    assert.equal(page.data.snippets.phase, 'stale')
    assert.equal(page.data.draft, '')
    assert.equal(socket.frames.length, 1)
    page.onUnload()
  }
})
test('a delayed confirmation expires on hide, terminal loss, dismissal or the review timeout', async () => {
  for (const event of ['hide', 'revoked', 'dismiss', 'timeout']) {
    let held
    const { page, socket, time } = await commands((path, req) => {
      if (path.startsWith('snippets/')) {
        held = req
        return false
      }
    })
    await page.showSnippets()
    page.reviewSnippet(select(saved(0).id))
    const pending = page.fillSnippet(select(page.data.snippets.preview.nonce))
    assert.equal(page.data.snippets.phase, 'checking')
    if (event === 'hide') page.onHide()
    if (event === 'revoked')
      socket.events.Message({
        data: JSON.stringify({ v: 1, type: 'session.closed', payload: { reason: 'revoked' } }),
      })
    if (event === 'dismiss') page.hideSnippets()
    if (event === 'timeout') time.advance(30_000)
    held.success(reply(saved(0)))
    await pending
    assert.equal(page.data.draft, '')
    assert.ok(!page.data.snippets?.preview)
    assert.equal(socket.frames.filter((f) => typeof f !== 'string').length, 0)
    page.onUnload()
  }
})

test('a different login invalidates the terminal even if the saved text still matches', async () => {
  let changed = false
  const { page, socket } = await commands((path) => {
    if (path.startsWith('snippets/')) changed = true
    if (changed && path === 'auth/me') return reply({ ...user, csrf_token: 'b'.repeat(43) })
  })
  await page.showSnippets()
  page.reviewSnippet(select(saved(0).id))
  await page.fillSnippet(select(page.data.snippets.preview.nonce))
  assert.equal(page.data.stage, 'expired')
  assert.equal(page.data.snippets, null)
  assert.equal(page.data.draft, '')
  assert.equal(socket.frames.filter((f) => typeof f !== 'string').length, 0)
  page.onUnload()
})

test('discarded paste blocks implicit submit but does not trap the empty snippet picker', async () => {
  for (const bad of ['one\ntwo', '\x1b[A', 'x'.repeat(4097), 'a\u2028b']) {
    const { page, socket } = await commands()
    page.key(touch('ctrl'))
    page.type(input(bad))
    page.submit()
    assert.equal(page.data.draft, '')
    assert.equal(page.data.ctrl, true)
    assert.match(page.data.feedback, /单行/)
    await page.showSnippets()
    assert.equal(page.data.snippets, null)
    page.key(touch('ctrl'))
    page.submit()
    await page.showSnippets()
    assert.equal(page.data.snippets?.phase, 'ready')
    page.hideSnippets()
    page.submit()
    await tick()
    assert.equal(socket.frames.length, 1)
    await page.showSnippets()
    page.reviewSnippet(select(saved(0).id))
    await page.fillSnippet(select(page.data.snippets.preview.nonce))
    await tick()
    assert.equal(page.data.draft, saved(0).command)
    assert.equal(socket.frames.length, 1)
    page.onUnload()
  }
})
