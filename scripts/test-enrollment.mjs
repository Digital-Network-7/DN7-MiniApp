// No SMTP, platform app, real identity or external endpoint is used here.
import { verifyLink } from './test-link.mjs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { origin, verify, loopback, createPage } from './loopback.mjs'

verify(process.argv[2], 'Supply a local DN7 Server executable')
const root = mkdtempSync(join(realpathSync('/tmp'), 'dn7-mini-'))
const socket = join(root, 'test.sock')
const mail = randomUUID() + '@example.invalid',
  password = randomUUID(),
  subject = randomUUID()
const linked = randomUUID()
const second = randomUUID() + '@example.invalid'
const expiredMail = randomUUID() + '@example.invalid'
const links = new Set()
const deliveries = new Map()
const proofs = new Set()
let code = ''
const adapter = createServer({ allowHalfOpen: true }, (client) => {
  client.setTimeout(4000, () => client.destroy())
  let data = ''
  client.setEncoding('utf8')
  client.on('data', (part) => {
    data += part
    if (data.length > 4096) client.destroy()
  })
  client.on('error', () => client.destroy())
  client.on('end', () => {
    try {
      const req = JSON.parse(data)
      if (req.operation === 'verify_mini' && proofs.delete(req.platform_code))
        client.end(JSON.stringify({ subject }))
      else if (req.operation === 'verify_mini' && links.delete(req.platform_code))
        client.end(JSON.stringify({ subject: linked }))
      else if (
        (req.operation === 'send_code' || req.operation === 'send_link_code') &&
        req.to === second &&
        /^\d{6}$/.test(req.code)
      ) {
        deliveries.set(req.operation, req.code)
        client.end('OK')
      } else if (
        req.operation === 'send_code' &&
        (req.to === mail || req.to === expiredMail) &&
        /^\d{6}$/.test(req.code)
      ) {
        code = req.code
        client.end('OK')
      } else client.end('{}')
    } catch {
      client.destroy()
    }
  })
})
let server
try {
  adapter.listen(socket)
  await once(adapter, 'listening')
  chmodSync(socket, 0o600)
  server = spawn(
    resolve(process.argv[2]),
    [
      '--data-dir',
      join(root, 'data'),
      '--signup-socket',
      socket,
      '--listen',
      '127.0.0.1:0',
      '--origin',
      origin,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const [line] = await Promise.race([
    once(createInterface({ input: server.stdout }), 'line', { signal: AbortSignal.timeout(9000) }),
    once(server, 'error'),
  ])
  const match = /^DN7 Server listening on (127\.0\.0\.1:[0-9]+)$/.exec(line)
  verify(match, 'private Server startup')
  const base = 'http://' + match[1]
  await verifyLink(
    base,
    second,
    (op) => {
      const value = deliveries.get(op)
      deliveries.delete(op)
      verify(value, 'dedicated verification message')
      return value
    },
    async () => {
      const token = randomUUID()
      links.add(token)
      return token
    },
  )
  console.log(
    'Passed explicit MiniApp approval, cancellation, atomic binding and fresh sign-in to the original UID.',
  )
  let cookie = ''
  const secretView = []
  const page = createPage(
    (req, signal) =>
      loopback(base, cookie, (value) => {
        cookie = value
      })(req, signal),
    async () => {
      const token = randomUUID()
      proofs.add(token)
      return token
    },
  )
  const setData = page.setData.bind(page)
  page.setData = (patch, done) => {
    const raw = JSON.stringify(patch)
    if (
      [subject, password, mail, ...proofs].some((v) => raw.includes(v)) ||
      raw.includes('csrf_token') ||
      raw.includes('challenge_id') ||
      raw.includes('platform_code') ||
      raw.includes('grant')
    )
      secretView.push(true)
    setData(patch, done)
  }
  const screen = (stage) => verify(page.data.accountPanel?.stage === stage, 'expected ' + stage)
  const act = async (action, form) => {
    const event = {
      currentTarget: { dataset: { action, token: page.data.accountPanel.token } },
      detail: { value: form },
    }
    if (form) await page.accountSubmit(event)
    else await page.accountAction(event)
  }
  page.onLoad()
  await page.onShow()
  verify(page.data.stage === 'expired' && page.data.canEnroll, 'no initial session')
  await page.manageAccount()
  screen('welcome')
  await act('signin')
  screen('enroll')
  await act('send', { email: expiredMail })
  screen('code')
  await act('verify', { code })
  screen('password')
  // Expire only this fixture's verified challenge while the form sits open.
  const db = new DatabaseSync(join(root, 'data', 'control.sqlite3'), { timeout: 2000 })
  try {
    verify(
      db
        .prepare(
          'UPDATE signup_challenges SET issued_at=1,expires_at=2 WHERE verified=1 AND recovery_email=?',
        )
        .run(expiredMail).changes === 1,
      'isolated challenge expiry',
    )
  } finally {
    db.close()
  }
  await act('create', { password, confirm: password })
  screen('enroll')
  verify(
    !cookie &&
      !page.data.accountPanel.account &&
      page.data.accountPanel.feedback.includes('重新验证辅助邮箱'),
    'expired grant requires a new verification',
  )
  console.log('Passed verified registration grant expiry without retrying creation.')
  code = ''
  await act('send', { email: mail })
  screen('code')
  const email = page.data.accountPanel.account
  verify(/^wx[a-z0-9]{8}@dn7\.cn$/.test(email), 'assigned address')
  await act('verify', { code })
  screen('password')
  await act('create', { password, confirm: password })
  screen('created')
  verify(!cookie, 'no implicit session after enrollment')
  await act('signin')
  verify(page.data.stage === 'ready' && page.data.canManageName, 'assigned account sign-in')
  const headers = { Origin: origin, 'Content-Type': 'application/json' }
  const signIn = await fetch(base + '/api/v1/auth/login', {
    method: 'POST',
    headers,
    redirect: 'error',
    body: JSON.stringify({ email, password }),
  })
  verify(signIn.status === 200, 'WebApp password login')
  const browser = signIn.headers.get('set-cookie').split(';')[0]
  const session = await signIn.json()
  const operate = async (action, id = '', form) => {
    const event = {
      currentTarget: { dataset: { token: page.data.networkPanel.token, action, id } },
      detail: { value: form },
    }
    if (form) await page.networkSubmit(event)
    else await page.networkAction(event)
  }
  await page.manageNetworks()
  verify(page.data.networkPanel.usage === 'Free · 已用 0 / 1', 'network inventory on MiniApp')
  await operate('new')
  await operate('create', '', { name: 'home', region: 'mainland' })
  verify(
    page.data.networkPanel.rows[0]?.name === 'home' && !page.data.networkPanel.create,
    'network created',
  )
  const inventory = async () =>
    (
      await fetch(base + '/api/v1/networks', {
        headers: { Cookie: browser, Origin: origin },
        redirect: 'error',
      })
    ).json()
  const shared = await inventory()
  verify(
    shared.items.length === 1 && shared.items[0].name === 'home' && !shared.forwarding,
    'WebApp inventory agrees',
  )
  const update = await fetch(base + '/api/v1/networks/order', {
    method: 'PUT',
    headers: {
      ...headers,
      Cookie: browser,
      'X-CSRF-Token': session.csrf_token,
      'If-Match': '"' + shared.revision + '"',
    },
    body: JSON.stringify({ network_ids: [shared.items[0].id] }),
    redirect: 'error',
  })
  verify(update.status === 200, 'browser updates user preference')
  await operate('remove', '0')
  await operate('delete')
  verify(
    page.data.networkPanel.page === 'stale' && (await inventory()).items.length === 1,
    'stale delete rejected',
  )
  await operate('reload')
  await operate('remove', '0')
  await operate('delete')
  verify(
    (await inventory()).items.length === 0 && page.data.networkPanel.create,
    'updated delete visible to both',
  )
  await operate('exit')
  await page.personal()
  await page.manageAccount()
  screen('profile')
  verify(page.data.accountPanel.remaining === 1, 'initial annual allowance')
  await act('rename', { name: 'autumn' })
  screen('review')
  await act('confirm', { password: randomUUID() })
  screen('review')
  verify(page.data.accountPanel.feedback.includes('密码'), 'bad step-up must preserve session')
  await act('confirm', { password })
  screen('profile')
  verify(
    page.data.accountPanel.remaining === 0 && page.data.accountPanel.prior === email,
    'claim and hold',
  )
  const me = async () =>
    fetch(base + '/api/v1/auth/me', {
      headers: { Cookie: browser, Origin: origin },
      redirect: 'error',
    })
  const changed = await (await me()).json()
  verify(
    changed.user.id === session.user.id && changed.user.email === 'autumn@dn7.cn',
    'WebApp shares permanent ID and new login',
  )
  await act('restore')
  screen('review')
  await act('confirm', { password })
  verify(
    page.data.accountPanel.remaining === 0 &&
      !page.data.accountPanel.canRestore &&
      page.data.accountPanel.account === email,
    'return once',
  )
  await act('exit')
  const change = await fetch(base + '/api/v1/account/password', {
    method: 'PUT',
    headers: { ...headers, Cookie: browser, 'X-CSRF-Token': session.csrf_token },
    redirect: 'error',
    body: JSON.stringify({ current_password: password, new_password: randomUUID() }),
  })
  verify(change.status === 204 && (await me()).status === 401, 'browser password revocation')
  await page.refresh()
  verify(
    page.data.stage === 'expired' && page.data.rows.length === 0 && !page.data.accountPanel,
    'MiniApp session revocation',
  )
  await page.manageAccount()
  await act('signin')
  verify(page.data.stage === 'ready', 'new assertion returns to existing account')
  page.onHide()
  page.onUnload()
  verify(secretView.length === 0, 'unexpected secret in page data')
  console.log(
    'Passed enrollment, session isolation, cross-client network changes, username restoration and revocation.',
  )
} finally {
  if (server?.exitCode === null && server.pid) {
    const done = once(server, 'exit')
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 8000)
    await done
    clearTimeout(timer)
  }
  adapter.close()
  rmSync(root, { recursive: true, force: true })
}
