import { text } from 'node:stream/consumers'
import { createPage, loopback, verify } from './loopback.mjs'

async function check() {
  const { port, cookie, expect } = JSON.parse(await text(process.stdin))
  verify(Number.isInteger(port) && port >= 1 && port <= 65535, 'invalid port')
  const transport = loopback('http://127.0.0.1:' + port, cookie)
  const requests = []
  const page = createPage((request, signal) => {
    requests.push(request.path)
    verify(request.method === 'GET', 'unexpected write operation')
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
    }[expect]
    verify(summary && row.detail.startsWith(summary), 'wrong device status')
    verify(requests.includes('/api/v1/agent/routes') === (expect !== 'offline'), 'standby query')
    verify(!requests.some((path) => path.includes('/agent/monitoring/')), 'unsolicited history read')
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
