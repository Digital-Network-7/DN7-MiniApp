// Exercise the native controller and portable file task only through Node.
// The independent fingerprint stays in the test driver. Never print it.
import { setTimeout as pause } from 'node:timers/promises'
import { Condition, runFixture, settings, verify } from './terminal-fixture.mjs'
import { exchangeFor } from './file-fixture.mjs'
import { transferPolicy, validALabels } from './destinations.mjs'
import pageRuntime from '../dist/runtime/page.js'
import runtime from '../dist/runtime/native.js'
import timers from '../dist/runtime/timers.js'
import server from '../dist/core/server.js'
import operations from '../dist/core/transfer/task.js'

async function exercise({ host, id, stats, live, logout }, transfer, expected) {
  let writes = 0,
    fileTickets = 0,
    ticketRequests = 0
  const instrumented = {
    ...host,
    request(req) {
      if (req.method === 'POST' && req.url.endsWith('/transfers')) fileTickets++
      if (req.method === 'POST' && req.url.endsWith('/sessions')) ticketRequests++
      if (req.method === 'PUT' && req.url.endsWith('/host-keys/' + id) && ++writes === 1) {
        return host.request({
          ...req,
          success(reply) {
            // Drop the acknowledgment only after the Server actually accepted it.
            if (reply.statusCode === 200) req.fail()
            else req.success(reply)
          },
        })
      }
      return host.request(req)
    },
  }
  const page = {
    ...pageRuntime.createPage(instrumented, settings, timers.clock),
    setData(patch, shown) {
      Object.assign(this.data, patch)
      if (shown) setImmediate(shown)
    },
  }
  const port = runtime.native(instrumented, settings, timers.clock)
  const other = new server.Server(port.http, port.permits, port.id, () => {}, validALabels)
  const policy = transferPolicy(settings.origin, [transfer.origin])
  const tap = { currentTarget: { dataset: { id } } }
  const action = (action) =>
    page.keyAction({ currentTarget: { dataset: { token: page.data.keys?.token, action } } })
  const at = (phase, version, withdraw) => {
    const view = page.data.keys
    verify(
      view?.phase === phase && view.version === String(version) && view.withdraw === withdraw,
      'owner review state ' + version,
    )
    const candidate = view.profiles[0]
    verify(
      view.profiles.length === 1 &&
        candidate.algorithm === 'ssh-ed25519' &&
        candidate.fingerprint === expected &&
        candidate.device.startsWith(id + ' · v') &&
        /^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(candidate.address),
      'independent profile comparison',
    )
  }
  const wait = async (ready, label) => {
    const end = performance.now() + 16000
    while (!ready()) {
      verify(live() && !stats.failed && performance.now() < end, label)
      await pause(20)
    }
  }
  const blocked = async () => {
    const data = await other.load()
    verify(
      !data.capabilities.length && !(await other.files(policy)).targets.length,
      'unapproved terminal and SFTP roles',
    )
  }
  page.onLoad()
  try {
    await page.onShow()
    const row = () => page.data.rows.find((d) => d.id === id)
    verify(
      page.data.stage === 'ready' && row()?.reviewable && !row().available,
      'pending review on a disabled SSH row',
    )
    await blocked()
    await page.reviewHost(tap)
    at('ready', 1, false)
    await action('review')
    await action('confirm')
    verify(page.data.keys?.phase === 'uncertain' && writes === 1, 'uncertain acknowledgment')
    await action('read')
    at('ready', 2, true)
    await action('back')
    verify(
      row()?.available && !ticketRequests && !fileTickets && writes === 1,
      'explicit confirmation only',
    )

    await other.load()
    const files = await other.files(policy)
    const target = files.targets.find((t) => t.device_id === id)
    verify(target, 'reviewed SFTP permission')
    const list = await files.prepare({
      device_id: id,
      identity_id: target.identity_id,
      operation: 'list',
      path: '',
    })
    const task = new operations.Task(
      list,
      { operation: 'list' },
      exchangeFor(transfer, live),
      timers.clock,
    )
    verify(
      (await task.run()).phase === 'succeeded' && task.directory().some((e) => e.name === 'Notes'),
      'real SFTP listing',
    )
    page.open(tap)
    await wait(
      () => page.data.input && page.data.display.text.includes('DN7 test PTY'),
      'authorized PTY',
    )
    const control = other.hostKeys(id)
    const snapshot = await control.read()
    verify(
      snapshot?.state === 'trusted' &&
        snapshot.version === 2 &&
        snapshot.target.fingerprint === expected,
      'second current observation',
    )
    const retired = await control.decide(snapshot, 'revoke')
    verify(retired.state === 'revoked' && retired.version === 3, 'withdrawal')
    control.close()
    await wait(() => !page.data.input && stats.closed === 1, 'active PTY revocation')
    await blocked()
    page.back()

    await page.reviewHost(tap)
    at('ready', 3, false)
    await action('review')
    await action('confirm')
    at('saved', 4, true)
    await action('back')
    verify(row()?.available, 'explicit authorization restored')
    await page.reviewHost(tap)
    at('ready', 4, true)
    await action('review')
    await action('revoke')
    at('saved', 5, false)
    await action('back')
    verify(!row()?.available, 'withdrawn row')
    await blocked()
    verify(
      writes === 4 && ticketRequests === 1 && fileTickets === 1 && stats.attached === 1,
      'no repeated PUT or automatic tickets',
    )
    await logout()
    await page.reviewHost(tap)
    verify(page.data.stage === 'expired' && !page.data.keys, 'expired account cleared')
  } finally {
    page.onUnload()
    other.clear()
    port.release()
  }
}
try {
  await runFixture(process.argv.slice(2), exercise, { files: true, hostKeys: true })
  console.log(
    'Local host key review passed. Independent fingerprint check, lost PUT recovery, metered SFTP and PTY, live revocation, reconfirmation, withdrawal and logout.',
  )
} catch (error) {
  console.error(
    'Local host key check failed during ' +
      (error instanceof Condition ? error.message : 'unexpected fixture operation') +
      '.',
  )
  process.exitCode = 1
}
