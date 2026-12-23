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
import runtime from '../dist/runtime/page.js'
import timers from '../dist/runtime/timers.js'

const origin = 'http://localhost:5173'
function verify(ok, label) {
  if (!ok) throw new Error(label)
}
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
    const transport = async (request, signal) => {
      const response = await fetch(base + request.path, {
        method: request.method,
        headers: { ...request.headers, Origin: origin, Cookie: cookie },
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
          : AbortSignal.timeout(6000),
        body: request.body,
      })
      const data = await response.arrayBuffer()
      return {
        status: response.status,
        body: Buffer.from(data).toString('utf8'),
        data,
        type: response.headers.get('content-type'),
      }
    }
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
  const settings = { origin: 'https://loopback-fixture.example.invalid', relays: [] }
  const host = {
    request(options) {
      const abort = new AbortController()
      verify(options.url.startsWith(settings.origin + '/api/v1/'), 'unexpected request origin')
      const path = options.url.slice(settings.origin.length)
      void accountTransport(
        { path, method: options.method, headers: options.header, body: options.data },
        abort.signal,
      ).then(
        (response) =>
          options.success({
            statusCode: response.status,
            data: response.data,
            header: { 'Content-Type': response.type },
          }),
        options.fail,
      )
      return { abort: () => abort.abort() }
    },
  }
  const page = {
    ...runtime.createPage(host, settings, timers.clock),
    setData(patch, done) {
      Object.assign(this.data, patch)
      done?.()
    },
  }
  page.onLoad()
  await page.onShow()
  verify(
    page.data.stage === 'ready' && page.data.total === 101 && page.data.pages === 6,
    'mobile paging',
  )
  page.search({ detail: { value: '临时设备 100' } })
  verify(
    page.data.matches === 1 && page.data.rows[0].available === false,
    'mobile search or permission',
  )
  page.favorite({ currentTarget: { dataset: { id: page.data.rows[0].id } } })
  verify(page.data.rows[0].favorite, 'mobile favorite')
  page.onHide()
  verify(page.data.rows.length === 0 && page.data.query === '', 'background cleanup')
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
    'Real DN7 Server passed. Two temporary accounts, 101 devices, two API pages, six mobile pages, search, favorites, background cleanup, account isolation and logout.',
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
