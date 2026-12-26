import assert from 'node:assert/strict'
import test from 'node:test'
import account from '../dist/core/account.js'
import { scenario } from './scenario.mjs'
import { reply } from './ports.mjs'
import { user } from './catalog.mjs'

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
const profile = {
  name: 'january',
  revision: 2,
  year: 2027,
  observed_at: 1798732800,
  next_reset_at: 1830268800,
  remaining: 1,
  protected: { name: 'december', can_restore: true, expires_at: 1798860800 },
  suggest_name: false,
}
const login = { ...user, user: { ...user.user, email: 'january@dn7.cn' } }
const act = (page, action, data, token = page.data.accountPanel.token) => {
  const event = { currentTarget: { dataset: { action, token } }, detail: { value: data } }
  return data ? page.accountSubmit(event) : page.accountAction(event)
}
const expired = () => reply({ error: { code: 'unauthorized' } }, 401, headers)
function signedIn(update) {
  return scenario({
    respond: (path, request) => {
      if (path === 'auth/me') return reply(login)
      if (path === 'account/name')
        return request.method === 'GET' ? reply(profile, 200, headers) : update(request)
    },
  })
}
async function open(page) {
  await page.onShow()
  await page.personal()
  await page.manageAccount()
  assert.equal(page.data.accountPanel.stage, 'profile')
}
test('the client shares DN7 case, calendar and protection validation', () => {
  assert.equal(account.candidate('Dn7-App'), 'dn7-app')
  assert.equal(account.profileValue(profile).name, 'january')
  for (const input of ['Kelvin', 'xy', 'Admin', 'ok@dn7.cn', 'a..b', 'user.', 'x'.repeat(33)])
    assert.throws(() => account.candidate(input))
  for (const extra of [
    { year: 2026 },
    { revision: -1 },
    { observed_at: profile.protected.expires_at },
    { suggest_name: true },
    { extra: 'unexpected' },
  ]) {
    assert.throws(() => account.profileValue({ ...profile, ...extra }))
  }
})
test('a second rename requires explicit consent for the earlier name, never a stale view', async () => {
  const writes = []
  const { page, patches } = signedIn((req) => {
    writes.push(req)
    return reply({ error: { code: 'version_conflict' } }, 412, headers)
  })
  await open(page)
  const secret = 'local test only!'
  const draft = page.data.accountPanel.token
  await act(page, 'rename', { name: 'february' })
  assert.equal(page.data.accountPanel.release, 'december@dn7.cn')
  await act(page, 'confirm', { password: secret, release: ['december@dn7.cn'] }, draft)
  await act(page, 'confirm', { password: secret, release: ['wrong@dn7.cn'] })
  assert.equal(writes.length, 0)
  await act(page, 'cancel')
  assert.equal(page.data.accountPanel.target, '')
  await act(page, 'rename', { name: 'february' })
  const token = page.data.accountPanel.token
  await Promise.all(
    [1, 2].map(() => act(page, 'confirm', { password: secret, release: ['december@dn7.cn'] }, token)),
  )
  assert.equal(writes.length, 1)
  assert.equal(writes[0].header['If-Match'], '"2"')
  assert.deepEqual(JSON.parse(writes[0].data).change, {
    action: 'rename',
    name: 'february',
    release: 'december',
  })
  assert.equal(page.data.accountPanel.stage, 'stale')
  assert.ok(!JSON.stringify(patches).includes(secret))
  await act(page, 'read')
  assert.equal(writes.length, 1)
  await act(page, 'restore')
  assert.equal(page.data.accountPanel.restore, true)
  assert.equal(page.data.accountPanel.release, '')
  page.onHide()
  assert.equal(page.data.accountPanel, null)
})
test('late platform assertions cannot continue after hide, send requests or reach page data', async () => {
  let release
  const proof = new Promise((resolve) => {
    release = resolve
  })
  let active
  const ready = new Promise((resolve) => {
    active = resolve
  })
  const { page, patches, requests } = scenario({
    proof: async () => {
      active()
      return proof
    },
    respond: (path) => {
      if (path === 'auth/me') return expired()
      if (path === 'auth/registration') return reply({ mode: 'verified' }, 200, headers)
    },
  })
  await page.onShow()
  await page.manageAccount()
  const pending = act(page, 'signin')
  await ready
  page.onHide()
  release('secret-proof')
  await pending
  assert.equal(page.data.accountPanel, null)
  assert.ok(!requests.some((req) => req.url.includes('mini/login')))
  assert.ok(!JSON.stringify(patches).includes('secret-proof'))
})
test('without an assertion, or outside verified mode, no platform code or enrollment request is issued', async () => {
  for (const proof of [
    undefined,
    () => {
      throw Error('unreachable')
    },
  ]) {
    const { page, requests } = scenario({
      proof,
      respond: (path) => {
        if (path === 'auth/me') return expired()
        if (path === 'auth/registration') return reply({ mode: 'local' }, 200, headers)
      },
    })
    await page.onShow()
    await page.manageAccount()
    if (proof) {
      await act(page, 'signin')
      assert.ok(page.data.accountPanel.feedback.includes('未开放'))
    } else assert.equal(page.data.accountPanel, null)
    assert.ok(!requests.some((req) => req.method !== 'GET'))
    page.onHide()
  }
})
test('malformed or non-private unbound results never offer automatic registration', async () => {
  for (const response of [
    reply({ error: { code: 'not_found' } }, 404),
    reply({ error: { code: 'other' } }, 404, headers),
    reply(null, 200, headers),
  ]) {
    const { page } = scenario({
      proof: async () => 'fixture',
      respond: (path) => {
        if (path === 'auth/me') return expired()
        if (path === 'auth/registration') return reply({ mode: 'verified' }, 200, headers)
        if (path === 'auth/mini/login') return response
      },
    })
    await page.onShow()
    await page.manageAccount()
    await act(page, 'signin')
    assert.equal(page.data.accountPanel.stage, 'welcome')
    page.onHide()
  }
})

test('an expired calendar review cannot spend a new year without confirmation', async () => {
  const writes = []
  const { page } = signedIn((request) => {
    writes.push(JSON.parse(request.data))
    return reply({ error: { code: 'name_year_changed' } }, 412, headers)
  })
  await open(page)
  for (const action of ['rename', 'restore']) {
    if (action === 'restore') await act(page, 'read')
    await act(page, action, action === 'rename' ? { name: 'february' } : undefined)
    const review = page.data.accountPanel
    assert.equal(review.stage, 'review')
    const count = writes.length
    await act(
      page,
      'confirm',
      { password: 'one time fixture secret', release: ['december@dn7.cn'] },
      review.token,
    )
    await act(
      page,
      'confirm',
      { password: 'one time fixture secret', release: ['december@dn7.cn'] },
      review.token,
    )
    assert.equal(writes.length, count + 1)
    assert.equal(writes[count].expected_year, 2027)
    assert.equal(review.year, 2027)
    assert.equal(page.data.accountPanel.stage, 'stale')
    assert.match(page.data.accountPanel.feedback, /年度/)
  }
})

async function atSignupPassword(finish) {
  const fixture = scenario({
    proof: async () => 'fixture',
    respond: (path) => {
      if (path === 'auth/me') return expired()
      if (path === 'auth/registration') return reply({ mode: 'verified' }, 200, headers)
      if (path === 'auth/mini/login') return reply({ error: { code: 'not_found' } }, 404, headers)
      if (path === 'auth/signup/start')
        return reply(
          {
            challenge_id: 'a03e4f46-c73e-48b3-8b23-2f9baa74d03e',
            email: 'wx12ab34cd@dn7.cn',
            expires_at: 1900000000,
          },
          202,
          headers,
        )
      if (path === 'auth/signup/verify') return reply({ grant: 'g'.repeat(43) }, 200, headers)
      if (path === 'auth/signup/finish') return finish()
    },
  })
  const { page } = fixture
  await page.onShow()
  await page.manageAccount()
  await act(page, 'signin')
  await act(page, 'send', { email: 'isolated@example.invalid' })
  await act(page, 'verify', { code: '123456' })
  assert.equal(page.data.accountPanel.stage, 'password')
  return fixture
}
const enrollmentSecret = 'sample-long-password'
const creation = { password: enrollmentSecret, confirm: enrollmentSecret }
test('expired signup proof returns to email verification and discards stale submissions', async () => {
  let attempts = 0
  const { page, patches } = await atSignupPassword(() => {
    attempts++
    return reply({ error: { code: 'verification_invalid' } }, 400, headers)
  })
  await act(page, 'create', { ...creation, confirm: 'mismatch' })
  assert.equal(page.data.accountPanel.stage, 'password')
  assert.equal(attempts, 0)
  const token = page.data.accountPanel.token
  await act(page, 'create', creation, token)
  assert.equal(page.data.accountPanel.stage, 'enroll')
  assert.match(page.data.accountPanel.feedback, /重新验证辅助邮箱/)
  assert.equal(page.data.accountPanel.account, '')
  await act(page, 'create', creation, token)
  assert.equal(attempts, 1)
  await act(page, 'send', { email: 'other@example.invalid' })
  assert.equal(page.data.accountPanel.stage, 'code')
  assert.ok(!JSON.stringify(patches).includes(enrollmentSecret))
  assert.ok(!JSON.stringify(patches).includes('g'.repeat(43)))
  page.onHide()
})
test('lost and malformed signup replies cannot consume a grant twice or claim expiry', async () => {
  for (const result of [
    reply({}, 201, headers),
    reply({ error: { code: 'verification_invalid' } }, 400),
    reply({}, 503, headers),
  ]) {
    let attempts = 0
    const { page } = await atSignupPassword(() => {
      attempts++
      return result
    })
    const token = page.data.accountPanel.token
    await act(page, 'create', creation, token)
    assert.equal(page.data.accountPanel.stage, 'welcome')
    assert.match(page.data.accountPanel.feedback, /登录/)
    assert.doesNotMatch(page.data.accountPanel.feedback, /过期|重新验证/)
    await act(page, 'create', creation, token)
    assert.equal(attempts, 1)
    page.onHide()
  }
})
