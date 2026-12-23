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
    const transport = async (request) => {
      const response = await fetch(base + request.path, {
        method: request.method,
        headers: { ...request.headers, Origin: origin, Cookie: cookie },
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        body: request.body,
      })
      return { status: response.status, body: await response.text() }
    }
    return {
      user,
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
  verify((await owner.logout()).status === 204, 'logout failed')
  let refused = false
  try {
    await owner.client.load()
  } catch (error) {
    refused = error.problem === 'wrong-session'
  }
  verify(refused, 'logout did not invalidate previous account')
  console.log(
    'Real DN7 Server passed. Two temporary accounts, 101 devices, two pages, account isolation and logout.',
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
