// Exercise the actual page controller against a local DN7 Server, Relay
// and OpenSSH with the lab's fixed PTY program. No platform runtime.
import { setTimeout as pause } from 'node:timers/promises'
import runtime from '../dist/runtime/page.js'
import timers from '../dist/runtime/timers.js'
import { Condition, runFixture, settings, verify } from './terminal-fixture.mjs'

async function exercise({ host, id, stats, live, revoke, logout, seedSnippet }) {
  const page = {
    ...runtime.createPage(host, settings, timers.clock),
    setData(patch, presented) {
      Object.assign(this.data, patch)
      if (presented) setImmediate(presented)
    },
  }
  const wait = async (condition, label, ms = 9000) => {
    const finish = performance.now() + ms
    while (!condition()) {
      verify(live() && !stats.failed && performance.now() < finish, label)
      await pause(20)
    }
  }
  const screen = () => page.data.display.text
  const submit = (text) => {
    verify(page.data.input, 'terminal input disabled')
    page.type({ detail: { value: text } })
    page.submit()
  }
  const open = async () => {
    const before = stats.session
    page.open({ currentTarget: { dataset: { id } } })
    await wait(
      () => page.data.input && screen().includes('DN7 test PTY') && screen().includes('dn7$'),
      'terminal attachment',
      16000,
    )
    verify(before !== stats.session && screen().includes('22 42'), 'a new 42 by 22 terminal')
  }
  page.onLoad()
  try {
    await page.onShow()
    verify(stats.agents === 200, 'Agent-aware Server required')
    verify(
      page.data.stage === 'ready' &&
        page.data.total === 1 &&
        page.data.rows[0]?.id === id &&
        page.data.rows[0].available,
      'authorized inventory',
    )
    await open()
    submit('stty size')
    await wait(() => screen().split('22 42').length === 3, 'PTY dimensions')
    const snippet = await seedSnippet()
    const prior = stats.inputBytes
    const select = (id) => ({ currentTarget: { dataset: { id } } })
    await page.showSnippets()
    verify(page.data.snippets?.rows.length === 1, 'account snippet catalog')
    page.searchSnippets({ detail: { value: 'Controlled' } })
    page.reviewSnippet(select(snippet))
    const preview = page.data.snippets?.preview
    verify(
      preview?.command === 'unicode' && preview.target.device === page.data.name,
      'controlled draft review',
    )
    await page.fillSnippet(select(preview.nonce))
    verify(
      !page.data.snippets && page.data.draft === 'unicode' && stats.inputBytes === prior,
      'no input before explicit submit',
    )
    page.submit()
    await wait(() => stats.inputBytes === prior + 8, 'explicit draft submission')
    await wait(() => screen().includes('第七网络'), 'split UTF-8')
    verify(!/[\u001b\ufffd]/.test(screen()), 'terminal control text')
    submit('wait')
    await wait(() => screen().includes('Interrupt me'), 'controlled wait')
    page.key({ currentTarget: { dataset: { key: 'interrupt' } } })
    await wait(() => screen().includes('SIGINT'), 'touch interrupt')
    const before = stats.received
    submit('output')
    await wait(
      () => stats.received >= before + 1048576 || !page.data.input,
      'receiving 1 MiB of PTY data',
      18000,
    )
    verify(page.data.input, 'terminal availability during output')
    await wait(() => stats.output === stats.received, 'cumulative receipts after output')
    await wait(() => screen().includes('dn7$'), 'redrawn prompt after output')
    verify(stats.acks >= 4, 'cumulative flow control')
    submit('exit')
    await wait(
      () => !page.data.input && stats.closed === 1 && page.data.status === '终端退出码 7',
      'normal terminal close and exit status 7',
    )
    page.back()
    await open()
    verify(
      stats.issued === 2 && stats.lookedUp === 1 && stats.replaced === 1,
      'recovery of the lost second response',
    )
    page.type({ detail: { value: 'unsent' } })
    await revoke()
    await wait(() => !page.data.input && stats.closed === 2, 'owner revocation')
    verify(page.data.status === '访问已撤销' && !screen() && !page.data.draft, 'revocation cleanup')
    page.back()
    await open()
    runtime.background()
    await wait(() => stats.closed === 3 && stats.released === 1, 'background release')
    verify(
      !page.data.terminal && !page.data.rows.length && !screen() && stats.closing === 1,
      'background cleanup',
    )
    await page.onShow()
    await open()
    await logout()
    await wait(() => stats.closed === 4 && !page.data.input, 'active session logout')
    verify(!screen() && !page.data.draft, 'revoked account cleanup')
    verify(
      stats.issued === 4 && stats.attached === 4 && stats.replaced === 1 && !stats.failed,
      'one fresh issue and attachment per user action',
    )
    page.onHide()
    await page.onShow()
    verify(page.data.stage === 'expired' && !page.data.rows.length, 'account expiration')
  } catch (error) {
    console.error(
      'Lab counters',
      JSON.stringify({
        issued: stats.issued,
        lookedUp: stats.lookedUp,
        replaced: stats.replaced,
        attached: stats.attached,
        closed: stats.closed,
        released: stats.released,
        received: stats.received,
        acknowledged: stats.output,
        receipts: stats.acks,
      }),
    )
    throw error
  } finally {
    page.onUnload()
  }
}

try {
  await runFixture(process.argv.slice(2), exercise)
  console.log(
    'Local terminal passed. Four sessions, 42×22 PTY, reviewed draft, split UTF-8, Ctrl+C, 1 MiB, exit 7, lost-response recovery, revocation, background close and active logout.',
  )
} catch (error) {
  const message = error instanceof Condition ? error.message : 'unexpected fixture failure'
  console.error('Local terminal check failed during ' + message + '.')
  process.exitCode = 1
}
