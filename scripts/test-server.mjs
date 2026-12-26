// Integration-only HTTP loopback upstream for the same-origin DN7 Server.
// It never opens a production endpoint, browser or native runtime.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import api from '../dist/core/server.js'
import { origin, verify, loopback, createPage } from './loopback.mjs'
import { exerciseEdits, exercisePageEdits } from './test-edits.mjs'
const path = process.argv[2]
verify(path, 'Supply a local DN7 Server executable')
const work = await mkdtemp(join(tmpdir(), 'dn7-mini-test-'))
let processHandle
try {
  processHandle = spawn(
    resolve(path),
    ['--data-dir', work, '--listen', '127.0.0.1:0', '--origin', origin],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const lines = createInterface({ input: processHandle.stdout })
  const [first] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    once(processHandle, 'error'),
  ])
  const match = /^DN7 Server listening on (127\.0\.0\.1:[0-9]+)$/.exec(first)
  verify(match, 'Server did not report a loopback endpoint')
  const base = 'http://' + match[1]
  async function account() {
    const headers = { Origin: origin, 'Content-Type': 'application/json' }
    const session = await fetch(base + '/api/v1/auth/register', {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        email: 'test-' + randomUUID() + '@example.invalid',
        password: randomUUID(),
      }),
    })
    verify(session.status === 201, 'temporary test account creation failed')
    const { user, csrf_token } = await session.json()
    const cookie = session.headers.get('set-cookie').split(';')[0]
    const transport = loopback(base, cookie)
    return {
      user,
      transport,
      client: new api.Server(
        transport,
        () => false,
        async () => randomUUID(),
      ),
      create: async (resource, data) => {
        const answer = await transport({
          path: '/api/v1/' + resource,
          method: 'POST',
          headers: { ...headers, 'X-CSRF-Token': csrf_token },
          body: JSON.stringify(data),
        })
        verify(answer.status === 201, 'test asset creation failed')
        return JSON.parse(answer.body)
      },
      replace: (kind, id, version, fields, wrong = false) =>
        transport({
          path: '/api/v1/' + kind + '/' + id,
          method: 'PUT',
          headers: {
            ...headers,
            'If-Match': '"' + version + '"',
            'X-CSRF-Token': wrong ? 'invalid' : csrf_token,
          },
          body: JSON.stringify(fields),
        }),
      logout: async () =>
        transport({
          path: '/api/v1/auth/logout',
          method: 'POST',
          headers: { 'X-CSRF-Token': csrf_token },
        }),
    }
  }
  const owner = await account()
  const second = await account()
  const identity = await owner.create('identities', {
    name: '测试身份',
    username: 'operator',
    kind: 'private_key',
  })
  for (let i = 0; i < 101; i++) {
    await owner.create('devices', {
      name: '临时设备 ' + i,
      port: 22,
      host: 'test-' + i + '.example.invalid',
      group: '回环集成',
      tags: ['linux'],
      identity_id: identity.id,
    })
  }
  const catalog = await owner.client.load()
  const beforeMembership = Date.now()
  const billing = await owner.client.membership()
  // The request may cross the promotion boundary on the local test server.
  const expectedPro = [beforeMembership, Date.now()].map((now) =>
    now < Date.parse('2027-07-01T00:00:00+08:00') ? 99 : 299,
  )
  const [free, pro, ultra] = billing.plans
  verify(
    billing.plan === 'free' &&
      free.monthly === 0 &&
      free.yearly === 0 &&
      expectedPro.includes(pro.monthly) &&
      pro.yearly === pro.monthly * 10 &&
      ultra.monthly === 990 &&
      ultra.yearly === 9900,
    'personal tier catalog',
  )
  verify(
    catalog.account.id === owner.user.id && catalog.identities.length === 1,
    'identity ownership',
  )
  verify(
    catalog.devices.length === 101 && new Set(catalog.devices.map((d) => d.id)).size === 101,
    'pagination',
  )
  verify(
    catalog.devices.every((d) => d.identity_id === identity.id),
    'linked identity',
  )
  verify(catalog.capabilities.length === 0, 'unexpected session authority')
  const excluded = await second.client.load()
  verify(
    excluded.devices.length === 0 && excluded.identities.length === 0,
    'other account saw assets',
  )
  // This Node-only adapter keeps each test account's cookie inside its own
  // loopback HTTP closure. The native page receives only public metadata.
  let accountTransport = owner.transport
  const page = createPage((...args) => accountTransport(...args))
  page.onLoad()
  await page.onShow()
  verify(
    page.data.stage === 'ready' && page.data.total === 101 && page.data.pages === 6,
    'mobile paging',
  )
  await page.personal()
  verify(
    page.data.personal === 'ready' &&
      page.data.plan.current === 'Free' &&
      page.data.plan.currentSpeed === '高速' &&
      page.data.plan.currentRank === '常规' &&
      page.data.plan.tiers.map((t) => t.speed).join(',') === '高速,极速,极速' &&
      page.data.plan.tiers.map((t) => t.priority).join(',') === '常规,优先,优先',
    'mobile membership',
  )
  page.closePlan()
  page.search({ detail: { value: '临时设备 100' } })
  verify(
    page.data.matches === 1 && page.data.rows[0].available === false,
    'mobile search or permission',
  )
  page.favorite({ currentTarget: { dataset: { id: page.data.rows[0].id } } })
  verify(page.data.rows[0].favorite, 'mobile favorite')
  page.onHide()
  verify(page.data.rows.length === 0 && page.data.query === '', 'background cleanup')
  await exerciseEdits(owner, second, catalog.devices[0], identity)
  await exercisePageEdits(owner, second)
  verify((await owner.logout()).status === 204, 'logout failed')
  let refused = false
  try {
    await owner.client.load()
  } catch (error) {
    refused = error.problem === 'wrong-session'
  }
  verify(refused, 'logout did not invalidate previous account')
  await page.onShow()
  verify(page.data.stage === 'expired' && page.data.rows.length === 0, 'mobile logout invalidation')
  page.onHide()
  accountTransport = second.transport
  await page.onShow()
  verify(
    page.data.stage === 'ready' && page.data.total === 0 && page.data.rows.length === 0,
    'mobile account isolation',
  )
  page.onUnload()
  console.log(
    'Real DN7 Server passed. Two temporary accounts, 101 devices, two API pages, six mobile pages, personal membership, search, favorites, conditional edits, ambiguous writes, background cleanup, account isolation and logout.',
  )
} finally {
  if (processHandle?.pid && processHandle.exitCode === null && processHandle.signalCode === null) {
    const exit = once(processHandle, 'exit')
    processHandle.kill('SIGTERM')
    const stop = setTimeout(() => processHandle.kill('SIGKILL'), 5000)
    try {
      await exit
    } finally {
      clearTimeout(stop)
    }
  }
  await rm(work, { recursive: true, force: true })
}
