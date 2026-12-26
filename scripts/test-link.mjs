// One isolated browser account. The same assertions and Page controller
// as the ordinary enrollment rehearsal exercise both cancellation and commit.
import { randomUUID } from 'node:crypto'
import { origin, verify, loopback, createPage } from './loopback.mjs'

export async function verifyLink(base, aux, message, assertion) {
  const password = randomUUID()
  const headers = { Origin: origin, 'Content-Type': 'application/json' }
  const post = async (path, body, status, auth = {}) => {
    const r = await fetch(base + '/api/v1/' + path, {
      method: 'POST',
      headers: { ...headers, ...auth },
      redirect: 'error',
      body: JSON.stringify(body),
    })
    verify(
      r.status === status && r.headers.get('cache-control') === 'no-store',
      'browser operation ' + path,
    )
    return r
  }
  const sign = async (path, body, status) => (await post('auth/signup/' + path, body, status)).json()
  const { challenge_id, email } = await sign(
    'start',
    { source: 'web', name: 'rowan', auxiliary_email: aux },
    202,
  )
  const { grant } = await sign('verify', { challenge_id, code: message('send_code') }, 200)
  await sign('finish', { challenge_id, grant, password }, 201)
  const login = await post('auth/login', { email, password }, 200)
  const { user, csrf_token } = await login.json()
  const Cookie = login.headers.get('set-cookie').split(';')[0]
  const browser = (path, body, status) =>
    post('account/mini/' + path, body, status, { Cookie, 'X-CSRF-Token': csrf_token })
  const start = async () =>
    (await browser('start', { current_password: password, confirm: true }, 201)).json()
  let mobile = ''
  const sensitive = [password, aux, Cookie, csrf_token, grant, challenge_id]
  const page = createPage(async (req, signal) => {
    const reply = await loopback(base, mobile, (token) => {
      mobile = token
    })(req, signal)
    if (req.path.endsWith('/link/preview') && reply.status === 200)
      sensitive.push(JSON.parse(reply.body).proof)
    if (req.body && JSON.parse(req.body).platform_code)
      sensitive.push(JSON.parse(req.body).platform_code)
    return reply
  }, assertion)
  const paint = page.setData.bind(page)
  let leaked = false
  page.setData = (patch, done) => {
    const raw = JSON.stringify(patch)
    if (sensitive.some((v) => raw.includes(v))) leaked = true
    paint(patch, done)
  }
  const panel = () => page.data.accountPanel
  const act = async (action, fields) => {
    const e = {
      currentTarget: { dataset: { token: panel().token, action } },
      detail: { value: fields },
    }
    if (fields) await page.accountSubmit(e)
    else await page.accountAction(e)
  }
  const getMe = (cookie) =>
    fetch(base + '/api/v1/auth/me', {
      headers: { Origin: origin, Cookie: cookie },
      redirect: 'error',
    })
  try {
    page.onLoad()
    await page.onShow()
    await page.manageAccount()
    for (const cancel of [true, false]) {
      const link = await start()
      const factor_code = message('send_link_code')
      sensitive.push(link.challenge_id, link.link_code, factor_code)
      await act('link')
      await act('previewLink', { code: link.link_code })
      verify(
        panel().stage === 'linkReview' && panel().account === email && !mobile,
        'same unbound account in review',
      )
      await act('approveLink', { review: [email] })
      const approval_code = panel().approval
      verify(
        panel().stage === 'linkApproved' && /^[A-Z2-7]{8}$/.test(approval_code) && !mobile,
        'approval only',
      )
      if (cancel) {
        await act('cancelLink')
        verify(
          panel().stage === 'welcome' && !panel().approval && !panel().feedback,
          'confirmed cancellation',
        )
      } else {
        await act('linkedLogin')
        verify(!mobile && panel().stage === 'linkApproved', 'no login before browser confirmation')
      }
      await browser(
        'confirm',
        { challenge_id: link.challenge_id, approval_code, factor_code, confirm: true },
        cancel ? 400 : 204,
      )
    }
    verify(
      !mobile && (await getMe(Cookie)).status === 401,
      'all former sessions retired and no implicit login',
    )
    await act('linkedLogin')
    verify(page.data.stage === 'ready' && !panel() && mobile, 'fresh app assertion after binding')
    const signed = await (await getMe(mobile)).json()
    verify(
      signed.user.id === user.id && signed.user.email === email && !leaked,
      'binding preserves the account and isolates consent',
    )
  } finally {
    page.onHide()
    page.onUnload()
  }
}
