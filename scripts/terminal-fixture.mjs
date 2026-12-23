// Node-only test boundary. This starts the unmodified DN7 Relay laboratory.
// Account data and the trust root stay in its private temporary directory.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { X509Certificate, randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { checkServerIdentity } from 'node:tls'
import WebSocket from 'ws'
import protocol from '../dist/core/json.js'

const origin = 'https://localhost:5173'
const endpoint = 'wss://127.0.0.1:17443/ws/v1/terminal'
export const settings = { origin, relays: [endpoint] }

export function verify(condition, label) {
  if (!condition) throw new Condition(label)
}

// Only static diagnostic labels may reach the runner. Never print a raw
// exception, frame, account, library error, HTTP header or response body.
export class Condition extends Error {}

async function readPrivate(path, directory = false) {
  const s = await lstat(path)
  verify(s.uid === process.getuid() && !(s.mode & 0o077), 'non-private fixture')
  if (directory) {
    verify(s.isDirectory() && (await realpath(path)) === path, 'unexpected directory')
    return
  }
  verify(s.isFile() && s.size > 0 && s.size <= 65536, 'invalid fixture file')
  return readFile(path)
}

async function details(line, files) {
  const prefix = 'DN7_TEST_DIR='
  verify(line?.startsWith(prefix), 'fixture startup')
  const dir = line.slice(prefix.length)
  verify(
    basename(dir) === 'browser' && /^dn7-integ-[a-z0-9_-]+$/i.test(basename(dirname(dir))),
    'unexpected laboratory',
  )
  await readPrivate(dirname(dir), true)
  await readPrivate(dir, true)
  const account = JSON.parse(await readPrivate(join(dir, 'account.json')))
  const node = JSON.parse(await readPrivate(join(dir, 'node.json')))
  verify(
    node.terminal === '127.0.0.1:17443' &&
      node.web_origin === origin &&
      account.relay_url === endpoint,
    'fixture destinations',
  )
  verify(
    /^[0-9a-f]{16}@example\.invalid$/.test(account.email) &&
      /^[A-Za-z0-9_-]{24,64}$/.test(account.password),
    'fixture account',
  )
  const authority = await readPrivate(join(dir, 'web-ca.der'))
  const leaf = await readPrivate(join(dir, 'terminal.der'))
  let transfer
  if (files) {
    verify(account.transfer_origin === 'https://127.0.0.1:17445', 'unexpected file role')
    transfer = {
      origin: account.transfer_origin,
      ca: new X509Certificate(await readPrivate(join(dir, 'transfer-ca.der'))).toString(),
      leaf: await readPrivate(join(dir, 'transfer.der')),
    }
  }
  return { account, ca: new X509Certificate(authority).toString(), leaf, dir, transfer }
}

export async function runFixture(args, exercise, { files = false, hostKeys = false } = {}) {
  verify(!hostKeys || files, 'host key checks require both isolated roles')
  verify(
    process.getuid?.() > 0 && args.length === 3,
    'supply integrated.py, dn7-server and the Relay binary directory',
  )
  const [script, server, bin] = await Promise.all(args.map((path) => realpath(path)))
  verify(
    basename(script) === 'integrated.py' && basename(server) === 'dn7-server',
    'expected local fixture executables',
  )
  const child = spawn(
    'python3',
    [
      '-B',
      script,
      '--server',
      server,
      '--bin-dir',
      bin,
      ...(files ? ['--files'] : []),
      ...(hostKeys ? ['--host-keys', '--metered'] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  const lines = createInterface({ input: child.stdout })
  let running = true
  const shutdown = () => {
    running = false
    child.kill('SIGTERM')
  }
  const live = () => running && child.exitCode === null && child.signalCode === null
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  let fixture
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(26000) }),
      once(child, 'exit').then(() => [null]),
    ])
    fixture = await details(line, files)
    const expected = hostKeys ? fixture.account.expected_host_fingerprint : undefined
    if (hostKeys)
      verify(
        typeof expected === 'string' && /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/.test(expected),
        'independent fixture fingerprint',
      )
    await exercise(await connect(fixture, live), fixture.transfer, expected)
  } finally {
    lines.close()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit', { signal: AbortSignal.timeout(22000) })
      shutdown()
      await done
    }
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    if (fixture) {
      const removed = await lstat(dirname(fixture.dir)).then(
        () => false,
        (error) => error.code === 'ENOENT',
      )
      verify(removed, 'temporary laboratory cleanup')
    }
  }
}

async function connect({ account, ca, leaf }, live) {
  let cookie
  const stats = {
    agents: 0,
    attached: 0,
    closed: 0,
    closing: 0,
    issued: 0,
    lookedUp: 0,
    replaced: 0,
    released: 0,
    acks: 0,
    received: 0,
    output: 0,
    inputBytes: 0,
    session: '',
    failed: false,
  }
  const id = protocol.uuid(account.device_id)
  function call(method, path, headers, body, signal) {
    verify(live() && /^\/api\/v1\/[a-z0-9_/?=-]+$/.test(path), 'unexpected HTTP destination')
    // Use the same local upstream as the first-party lab. No proxy, generic
    // URL handling, browser profile or automatic redirect following.
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: 18700,
          method,
          agent: false,
          path,
          signal,
          headers: { ...headers, Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
        },
        (res) => {
          if (
            path.startsWith('/api/v1/host-keys/') &&
            ['etag', 'cache-control', 'content-type'].some(
              (name) => (res.headersDistinct[name]?.length ?? 0) > 1,
            )
          ) {
            res.resume()
            reject(new Condition('ambiguous host key response headers'))
            return
          }
          const chunks = []
          let length = 0
          res.on('error', reject)
          res.on('data', (chunk) => {
            length += chunk.byteLength
            if (length > 524288) res.destroy(new Condition('oversized fixture response'))
            else chunks.push(chunk)
          })
          res.on('end', () =>
            resolve({
              statusCode: res.statusCode,
              header: res.headers,
              data: Uint8Array.from(Buffer.concat(chunks)).buffer,
            }),
          )
        },
      )
      req.on('error', reject)
      req.end(body)
    })
  }
  const login = await call(
    'POST',
    '/api/v1/auth/login',
    { 'Content-Type': 'application/json' },
    JSON.stringify({ email: account.email, password: account.password }),
    AbortSignal.timeout(8000),
  )
  verify(login.statusCode === 200, 'isolated account sign-in')
  cookie = login.header['set-cookie']?.[0]?.split(';')[0]
  verify(/^__Host-dn7_session=[A-Za-z0-9_-]{43}$/.test(cookie), 'isolated session')
  const csrf = JSON.parse(Buffer.from(login.data)).csrf_token
  verify(/^[A-Za-z0-9_-]{43}$/.test(csrf), 'isolated anti-forgery token')
  const owner = async (method, path) => {
    const response = await call(
      method,
      '/api/v1/' + path,
      { 'X-CSRF-Token': csrf },
      undefined,
      AbortSignal.timeout(8000),
    )
    verify(response.statusCode === 204, 'owner request')
  }
  const host = {
    getRandomValues(options) {
      options.success({ randomValues: Uint8Array.from(randomBytes(options.length)).buffer })
    },
    request(options) {
      verify(options.url.startsWith(origin + '/api/v1/'), 'native HTTP destination')
      const path = options.url.slice(origin.length)
      const abort = new AbortController()
      void call(options.method, path, options.header, options.data, abort.signal)
        .then((response) => {
          if (path === '/api/v1/agent/devices') stats.agents = response.statusCode
          if (
            options.method === 'POST' &&
            path === '/api/v1/sessions' &&
            response.statusCode === 201
          ) {
            const issued = JSON.parse(Buffer.from(response.data))
            stats.issued++
            stats.session = protocol.uuid(issued.session_id)
            // Simulate a lost response to the second real creation. The
            // client must recover that operation without another creation.
            if (stats.issued === 2) {
              options.fail()
              return
            }
          }
          if (path === '/api/v1/sessions/status' && response.statusCode === 200) stats.lookedUp++
          if (path === '/api/v1/sessions/replace' && response.statusCode === 200) {
            verify(
              JSON.parse(Buffer.from(response.data)).session_id === stats.session,
              'replacement session mismatch',
            )
            stats.replaced++
          }
          if (options.method === 'DELETE' && response.statusCode === 204) stats.released++
          options.success(response)
        })
        .catch(options.fail)
      return { abort: () => abort.abort() }
    },
    connectSocket(options) {
      verify(live() && options.url === endpoint, 'native WebSocket destination')
      const socket = new WebSocket(endpoint, {
        origin,
        agent: false,
        perMessageDeflate: false,
        followRedirects: false,
        maxPayload: 32768,
        handshakeTimeout: options.timeout,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
        checkServerIdentity(name, cert) {
          return (
            checkServerIdentity(name, cert) ??
            (cert.raw.equals(leaf) ? undefined : new Condition('unexpected laboratory certificate'))
          )
        },
      })
      socket.binaryType = 'arraybuffer'
      let onOpen, onMessage, onError, onClose
      let header
      socket.on('upgrade', (response) => {
        header = response.headers
      })
      socket.on('open', () => onOpen?.({ header }))
      socket.on('error', () => {
        stats.failed = true
        onError?.()
      })
      socket.on('close', () => {
        stats.closed++
        onClose?.()
      })
      socket.on('message', (data, binary) => {
        if (binary) stats.received += data.byteLength
        onMessage?.({ data: binary ? data : data.toString('utf8') })
      })
      return {
        onOpen(fn) {
          onOpen = fn
        },
        onMessage(fn) {
          onMessage = fn
        },
        onError(fn) {
          onError = fn
        },
        onClose(fn) {
          onClose = fn
        },
        offOpen() {
          onOpen = undefined
        },
        offMessage() {
          onMessage = undefined
        },
        offError() {
          onError = undefined
        },
        offClose() {
          onClose = undefined
        },
        send({ data, success, fail }) {
          if (typeof data === 'string') {
            const frame = JSON.parse(data)
            if (frame.type === 'session.attach') {
              stats.attached++
              stats.received = 0
              stats.output = 0
            }
            if (frame.type === 'session.close') stats.closing++
            if (frame.type === 'terminal.ack') {
              const next = Number(frame.payload.consumed_bytes)
              verify(next > stats.output && next <= stats.received, 'invalid cumulative receipt')
              stats.output = next
              stats.acks++
            }
          }
          if (typeof data !== 'string') stats.inputBytes += data.byteLength
          socket.send(data, (error) => (error ? fail() : success({})))
        },
        close({ code }) {
          socket.close(code)
        },
      }
    },
  }
  return {
    host,
    id,
    stats,
    live,
    seedSnippet: async () => {
      const draft = { name: 'Controlled UTF-8 lab', command: 'unicode' }
      const response = await call(
        'POST',
        '/api/v1/snippets',
        { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
        JSON.stringify(draft),
        AbortSignal.timeout(8000),
      )
      verify(response.statusCode === 201, 'create fixture snippet')
      const saved = JSON.parse(Buffer.from(response.data))
      verify(
        saved.version === 1 && saved.name === draft.name && saved.command === draft.command,
        'saved fixture text',
      )
      return protocol.uuid(saved.id)
    },
    revoke: () => owner('DELETE', 'sessions/' + protocol.uuid(stats.session)),
    logout: () => owner('POST', 'auth/logout'),
  }
}
