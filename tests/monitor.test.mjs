import test from 'node:test'
import assert from 'node:assert/strict'
import { user, host, observed } from './catalog.mjs'
import { scenario, select } from './scenario.mjs'
import { reply } from './ports.mjs'
import { utc, tick } from './shared.mjs'
import wire from '../dist/core/monitor.js'

const now = utc / 1000,
  target = 'agent/monitoring/' + observed.agent_id
const rule = { enabled: true, cpu_percent: 90, memory_percent: 90, disk_percent: 90 }
const point = {
  samples: 2,
  cpu_bp: null,
  memory_bp: 9861,
  disk_bp: 0,
  receive_bps: '18446744073709551615',
  send_bps: null,
}
const raised = {
  id: '31',
  kind: 'memory',
  started_at: now - 10,
  ended_at: null,
  outcome: null,
  threshold_percent: 90,
  observed_bp: 9512,
}
const closed = {
  id: '30',
  kind: 'no_data',
  started_at: now - 200,
  ended_at: now - 100,
  outcome: 'offline',
  threshold_percent: null,
  observed_bp: null,
}
function report(period = 'hour', enabled = true) {
  const [n, step] = { hour: [60, 60], day: [96, 900], week: [168, 3600] }[period]
  return {
    agent_id: observed.agent_id,
    device_id: observed.device_id,
    revision: enabled ? 2 : 1,
    policy: { ...rule, enabled },
    online: true,
    capable: true,
    observed_at: now,
    last_heartbeat_at: enabled ? now : null,
    last_sample_at: enabled ? now : null,
    history: {
      period,
      step,
      start: now + 1 - n * step,
      points: Array.from({ length: n }, (_, i) => (enabled && i % 2 === 1 ? { ...point } : null)),
      traffic: enabled
        ? { seconds: 30, received: '36893488147419103230', sent: '0' }
        : { seconds: 0, received: null, sent: null },
    },
    alerts: enabled
      ? { active: [{ ...raised }], recent: [{ ...closed }], next: null }
      : { active: [], recent: [], next: null },
  }
}
const response = (data, status = 200) =>
  reply(data, status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
const open = (page) => page.monitorDevice(select(observed.device_id))
const click = (page, action, id = '', token = page.data.monitorPanel.token) =>
  page.monitorAction({ currentTarget: { dataset: { token, action, id } } })
const values = { cpu: '90', memory: '90', disk: '90', confirm: ['yes'] }
const save = (page, value = values, token = page.data.monitorPanel.token) =>
  page.monitorSubmit({
    currentTarget: { dataset: { token } },
    detail: { value },
  })
function read(data, before = null) {
  return wire.report(JSON.stringify(data), observed, 'hour', before)
}
test('monitoring preserves unknown readings, a true zero, and full-width counters', () => {
  const data = read(report())
  assert.equal(data.history.received, '36893488147419103230')
  assert.equal(data.history.items[59].rx, '18446744073709551615')
  assert.equal(data.history.items[59].cpu, null)
  assert.equal(data.history.items[59].disk, 0)
  assert.equal(data.history.items[58], null)
  assert.throws(() =>
    wire.report(
      JSON.stringify(report()).replace('"samples":2', '"samples":2,"samples":1'),
      observed,
      'hour',
      null,
    ),
  )
  assert.throws(() => read(report(), '30'))
  assert.throws(() => wire.suffix('week', '1&before=2'))
  assert.throws(() => wire.suffix('all', null))
})
for (const [kind, change] of Object.entries({
  foreign: (d) => {
    d.agent_id = host.id
  },
  wrongDevice: (d) => {
    d.device_id = host.id
  },
  unknown: (d) => {
    d.history.points[1].path = 'bad'
  },
  missing: (d) => {
    d.history.points.pop()
  },
  capability: (d) => {
    d.online = false
  },
  threshold: (d) => {
    d.policy.memory_percent = 101
  },
  cadence: (d) => {
    d.history.points[1].samples = 5
  },
  counter: (d) => {
    d.history.points[1].receive_bps = '18446744073709551616'
  },
  period: (d) => {
    d.history.period = 'day'
  },
  time: (d) => {
    d.last_sample_at++
  },
  coverage: (d) => {
    d.history.traffic.seconds = 0
  },
  interval: (d) => {
    d.history.start--
  },
  currency: (d) => {
    d.history.traffic.received = '001'
  },
  empty: (d) => {
    d.history.points.fill(null)
  },
  stale: (d) => {
    d.last_sample_at = now - 90
  },
  future: (d) => {
    d.alerts.active[0].started_at = now + 1
  },
  duplicate: (d) => {
    d.alerts.recent[0].id = '31'
  },
  open: (d) => {
    d.alerts.recent[0].ended_at = null
  },
  disabled: (d) => {
    d.policy.enabled = false
  },
  cursor: (d) => {
    d.alerts.next = '30'
  },
  floor: (d) => {
    d.alerts.active[0].observed_bp = 8912
  },
  sign: (d) => {
    d.history.points[1].memory_bp = -1
  },
}))
  test('reject inconsistent monitor ' + kind, () => {
    const data = report()
    change(data)
    assert.throws(() => read(data))
  })

test('only visible Agents can show the panel, which clears on expiry and on hide', async () => {
  const { page, time, requests, sockets } = scenario({
    respond(path) {
      if (path === target + '?period=hour') return response(report())
      if (path === target + '?period=week') return response(report('week'))
    },
  })
  await page.onShow()
  const baseline = requests.length
  await page.monitorDevice(select(host.id))
  assert.equal(requests.length, baseline)
  assert.equal(page.data.monitorPanel, null)
  await open(page)
  const panel = page.data.monitorPanel
  assert.equal(panel.detail.rows.length, 8)
  assert.match(panel.detail.rows[0].details, /CPU —.*98.61%.*磁盘 0%/)
  assert.equal(panel.detail.rows[1].details, '未采集')
  assert.match(panel.detail.active[0].title, /内存/)
  assert.equal(panel.detail.recent[0].result, '设备离线')
  assert.equal(panel.detail.received, '36,893,488,147,419,103,230 B')
  assert.equal(panel.detail.sent, '0 B')
  for (const secret of [user.csrf_token, observed.device_id, observed.agent_id])
    assert.ok(!JSON.stringify(panel).includes(secret))
  await click(page, 'window', 'week')
  await click(page, 'next')
  await click(page, 'previous', '', panel.token)
  assert.equal(page.data.monitorPanel.detail.page, 2)
  assert.equal(page.data.monitorPanel.detail.pages, 21)
  await click(page, 'previous')
  assert.equal(page.data.monitorPanel.detail.page, 1)
  await page.open(select(host.id))
  assert.equal(sockets.length, 0)
  time.advance(120_000)
  assert.equal(page.data.monitorPanel.mode, 'stale')
  assert.equal(page.data.monitorPanel.detail, null)
  await click(page, 'reload')
  assert.equal(page.data.monitorPanel.mode, 'summary')
  page.onHide()
  assert.equal(page.data.monitorPanel, null)
  assert.equal(time.pending(), 0)
})

test('explicit consent, version and session guard each change and cancel never writes', async () => {
  let current = report('hour', false)
  const { page, requests } = scenario({
    respond(path, req) {
      if (path.startsWith(target + '?')) return response(current)
      if (path === target) {
        const { confirm, ...policy } = JSON.parse(req.data)
        assert.equal(confirm, true)
        assert.equal(req.header['X-CSRF-Token'], user.csrf_token)
        assert.equal(req.header['If-Match'], '"' + current.revision + '"')
        current = { ...current, revision: current.revision + 1, policy }
        return response(current)
      }
    },
  })
  await page.onShow()
  await open(page)
  const writes = () => requests.filter((r) => r.method === 'PUT')
  await click(page, 'enable')
  await save(page, { ...values, confirm: [] })
  await save(page, { ...values, cpu: '00' })
  await save(page, { ...values, memory: '101' })
  assert.equal(writes().length, 0)
  const token = page.data.monitorPanel.token
  await Promise.all([save(page, values, token), save(page, values, token)])
  assert.equal(writes().length, 1)
  assert.equal(page.data.monitorPanel.detail.enabled, true)
  await click(page, 'change')
  await save(page)
  assert.match(page.data.monitorPanel.message, /调整阈值/)
  await save(page, { ...values, cpu: '72' })
  assert.equal(page.data.monitorPanel.detail.cpu, 72)
  await click(page, 'disable')
  await click(page, 'back')
  assert.equal(writes().length, 2)
  await click(page, 'disable')
  await save(page, { confirm: ['yes'] })
  assert.equal(writes().length, 3)
  assert.equal(page.data.monitorPanel.detail.enabled, false)
  await click(page, 'exit')
  assert.equal(page.data.monitorPanel, null)
  page.onUnload()
})
test('the older button uses only the exact server cursor on the selected period', async () => {
  const data = report('day')
  data.alerts.recent = Array.from({ length: 20 }, (_, i) => ({ ...closed, id: String(30 - i) }))
  data.alerts.next = '11'
  const { page } = scenario({
    respond(path) {
      if (path === target + '?period=hour') return response(report())
      if (path === target + '?period=day') return response(data)
      if (path === target + '?period=day&before=11')
        return response({
          ...data,
          alerts: { active: [], recent: [{ ...closed, id: '2' }], next: null },
        })
    },
  })
  await page.onShow()
  await open(page)
  await click(page, 'window', 'day')
  assert.equal(page.data.monitorPanel.detail.more, true)
  await click(page, 'older', '&before=1')
  assert.equal(page.data.monitorPanel.older, true)
  assert.equal(page.data.monitorPanel.detail.recent.length, 1)
  await click(page, 'reload')
  assert.equal(page.data.monitorPanel.detail.recent.length, 20)
  page.onUnload()
})
test('unavailable local metrics, uncertain writes and session replacement fail closed', async () => {
  let mode = 'disabled'
  const { page, requests } = scenario({
    respond(path) {
      if (path === target + '?period=hour') {
        if (mode === 'change') {
          mode = 'changed'
          return response(report())
        }
        if (mode === 'cached') return reply(report())
        return response({ ...report('hour', false), capable: mode !== 'disabled' })
      }
      if (path === target) return response({ ok: true })
      if (mode === 'changed' && path === 'auth/me')
        return reply({ ...user, csrf_token: 'b'.repeat(43) })
    },
  })
  await page.onShow()
  await open(page)
  await click(page, 'enable')
  assert.equal(page.data.monitorPanel.mode, 'summary')
  mode = 'cached'
  await click(page, 'reload')
  assert.equal(page.data.monitorPanel.mode, 'stale')
  mode = 'enabled'
  await click(page, 'reload')
  await click(page, 'enable')
  await save(page)
  assert.equal(page.data.monitorPanel.detail, null)
  assert.match(page.data.monitorPanel.message, /待确认/)
  await click(page, 'save')
  assert.equal(requests.filter((r) => r.method === 'PUT').length, 1)
  mode = 'change'
  await click(page, 'reload')
  assert.equal(page.data.stage, 'expired')
  assert.equal(page.data.monitorPanel, null)
  page.onUnload()
})

test('late responses cannot repopulate a hidden page', async () => {
  let pending
  const { page } = scenario({
    respond(path, req) {
      if (path.startsWith(target)) {
        pending = req
        return false
      }
    },
  })
  await page.onShow()
  const out = open(page)
  await tick()
  assert.equal(page.data.monitorPanel.busy, true)
  page.onHide()
  pending.success(response(report()))
  await out
  assert.equal(page.data.monitorPanel, null)
})

test('active CPU alerts retain the trigger even when the newest interval lacks a reading', async () => {
  for (const cpu of [null, 0, 8543]) {
    const { page } = scenario({
      respond(path) {
        if (path !== target + '?period=hour') return
        const snapshot = report()
        snapshot.alerts.active[0].kind = 'cpu'
        snapshot.history.points.at(-3).cpu_bp = 9933
        snapshot.history.points.at(-1).cpu_bp = cpu
        return response(snapshot)
      },
    })
    await page.onShow()
    await open(page)
    const { active, cpuNote, interrupted } = page.data.monitorPanel.detail
    assert.equal(active.length, 1)
    assert.match(active[0].detail, /触发时 95.12%/)
    assert.equal(active[0].result, '')
    assert.equal(interrupted, false)
    assert.match(cpuNote, cpu === null ? /等待新的 CPU/ : cpu === 0 ? /均值 0%/ : /均值 85.43%/)
    assert.doesNotMatch(cpuNote, /99.33%/)
    page.onUnload()
  }
})
