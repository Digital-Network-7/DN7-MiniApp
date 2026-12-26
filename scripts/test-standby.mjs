import { setTimeout as wait } from 'node:timers/promises'
import { text } from 'node:stream/consumers'
import { createPage, loopback, verify } from './loopback.mjs'

async function networks(page) {
  const panel = () => page.data.networkPanel
  const click = (action, id = '') =>
    page.networkAction({ currentTarget: { dataset: { token: panel().token, action, id } } })
  await page.manageNetworks()
  await click('new')
  await page.networkSubmit({
    currentTarget: { dataset: { token: panel().token } },
    detail: { value: { name: '申请测试', region: 'mainland' } },
  })
  verify(panel().rows.length === 1, 'network creation')
  await click('devices', '0')
  await click('choose')
  verify(panel().devices.rows.length === 1, 'available device')
  await click('request', '0')
  verify(panel().devices.mode === 'confirm' && panel().devices.adding, 'request intent')
  await click('commit')
  for (let attempts = 0; attempts < 25; attempts++) {
    if (panel().devices.rows[0]?.status === '节点已确认通知') break
    await wait(200)
    await click('refresh')
  }
  verify(panel().devices.rows[0]?.status === '节点已确认通知', 'notice receipt')
  await click('withdraw', '0')
  verify(panel().devices.mode === 'confirm' && !panel().devices.adding, 'withdrawal')
  await click('commit')
  verify(panel().devices.mode === 'list' && !panel().devices.rows.length, 'empty list')
}

async function check() {
  const { port, cookie, expect } = JSON.parse(await text(process.stdin))
  verify(Number.isInteger(port) && port >= 1 && port <= 65535, 'invalid port')
  const transport = loopback('http://127.0.0.1:' + port, cookie)
  const requests = []
  const network = expect === 'networks'
  const writes = []
  const page = createPage((request, signal) => {
    requests.push(request.path)
    if (request.method !== 'GET') {
      verify(
        network &&
          ((request.method === 'POST' && request.path === '/api/v1/networks') ||
            (request.method === 'PUT' &&
              /^\/api\/v1\/networks\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/requests$/.test(
                request.path,
              ))),
        'unexpected write operation',
      )
      writes.push(request.method)
    }
    return transport(request, signal)
  })
  page.onLoad()
  try {
    await page.onShow()
    verify(page.data.stage === 'ready', 'unavailable page')
    verify(!JSON.stringify(page.data).includes(cookie), 'session leakage')
    if (expect === 'empty') {
      verify(!page.data.rows.length && page.data.total === 0, 'unexpected device')
      return
    }
    const [row] = page.data.rows
    verify(page.data.rows.length === 1 && row.kind === 'agent' && !row.available, 'agent identity')
    const summary = {
      offline: 'Agent · 离线',
      online: 'Agent · 在线 · 暂未待命',
      ready: 'Agent · 在线 · 待命就绪',
    }[network ? 'ready' : expect]
    verify(summary && row.detail.startsWith(summary), 'wrong device status')
    verify(requests.includes('/api/v1/agent/routes') === (expect !== 'offline'), 'standby query')
    verify(!requests.some((path) => path.includes('/agent/monitoring/')), 'unsolicited history read')
    if (network) {
      await networks(page)
      verify(writes.join() === 'POST,PUT,PUT', 'unexpected retry')
      verify(!JSON.stringify(page.data).includes(cookie), 'network session leakage')
      return
    }
    await page.monitorDevice({ currentTarget: { dataset: { id: row.id } } })
    const view = page.data.monitorPanel
    verify(
      view?.mode === 'summary' && view.detail?.online === (expect !== 'offline'),
      'monitoring presence',
    )
    verify(!view.detail.capable && !view.detail.enabled && !view.detail.show, 'default history')
    verify(
      requests.filter((path) => path.includes('/agent/monitoring/')).length === 1,
      'monitoring request',
    )
    await page.monitorAction({ currentTarget: { dataset: { token: view.token, action: 'enable' } } })
    verify(page.data.monitorPanel.mode === 'summary', 'unexpected consent action')
    verify(!JSON.stringify(view).includes(cookie), 'monitoring session leakage')
  } finally {
    page.onUnload()
  }
}

// Never print the input, session or any account response.
check().catch(() => {
  console.error('The disposable mobile standby check failed.')
  process.exitCode = 1
})
