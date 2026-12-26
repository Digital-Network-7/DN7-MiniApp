import test from 'node:test'
import assert from 'node:assert/strict'
import { scenario } from './scenario.mjs'
import { reply, bytes } from './ports.mjs'

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
const account = 'fir@dn7.cn'
const proof = 'ml1.' + 'A'.repeat(43)
const times = { observed_at: 3000, expires_at: 3120 }
const sample = { account, proof, ...times }
const approval = { approval_code: 'AABB2345', observed_at: 3020, expires_at: 3120 }
function rig({ preview, approve, provide, verified = true } = {}) {
  let id = 0
  const setup = scenario({
    proof: provide ?? (async () => 'fresh-assertion-' + ++id),
    respond: (path) => {
      switch (path) {
        case 'auth/me':
          return reply({ error: { code: 'unauthorized' } }, 401, headers)
        case 'auth/registration':
          return reply({ mode: verified ? 'verified' : 'local' }, 200, headers)
        case 'auth/mini/login':
          return reply({ error: { code: 'not_found' } }, 404, headers)
        case 'auth/mini/link/preview':
          return preview ?? reply(sample, 200, headers)
        case 'auth/mini/link/approve':
          return approve ?? reply(approval, 200, headers)
        case 'auth/mini/link/cancel':
          return { statusCode: 204, data: bytes(''), header: headers }
      }
    },
  })
  const page = setup.page
  const view = () => page.data.accountPanel
  const act = (action, fields, token = view().token) => {
    const event = { currentTarget: { dataset: { token, action } }, detail: { value: fields } }
    return fields ? page.accountSubmit(event) : page.accountAction(event)
  }
  async function open(unknown = false) {
    await page.onShow()
    await page.manageAccount()
    if (unknown) await act('signin')
    await act('link')
    assert.equal(view().stage, 'linkCode')
  }
  const writes = () => setup.requests.filter((req) => req.method === 'POST')
  const previewCode = () => act('previewLink', { code: 'xyza2345' })
  const agree = (token) => act('approveLink', { review: [account] }, token)
  return { ...setup, act, view, open, writes, previewCode, agree }
}
test('a reviewed account needs two assertions, one explicit approval and no automatic registration or session', async () => {
  const { page, patches, open, act, view, previewCode, agree, writes, time } = rig()
  await open()
  const previous = view().token
  await previewCode()
  assert.equal(view().stage, 'linkReview')
  assert.equal(view().account, account)
  assert.equal(view().approval, '')
  await agree(previous)
  await act('approveLink', { review: ['wrong@dn7.cn'] })
  assert.equal(writes().length, 1)
  const token = view().token
  await Promise.all([agree(token), agree(token)])
  assert.equal(view().stage, 'linkApproved')
  assert.equal(view().approval, approval.approval_code)
  assert.deepEqual(
    writes().map((r) => JSON.parse(r.data)),
    [
      { link_code: 'XYZA2345', platform_code: 'fresh-assertion-1' },
      { proof, account, platform_code: 'fresh-assertion-2', confirm: true },
    ],
  )
  const exposed = JSON.stringify(patches)
  for (const value of [
    'XYZA2345',
    'xyza2345',
    'fresh-assertion-',
    proof,
    'platform_code',
    'csrf_token',
    'challenge_id',
  ])
    assert.ok(!exposed.includes(value))
  await act('linkedLogin')
  assert.equal(view().stage, 'linkApproved')
  assert.match(view().feedback, /网页/)
  assert.equal(writes().length, 3)
  assert.ok(!writes().some((r) => r.url.includes('signup')))
  page.onHide()
  assert.equal(page.data.accountPanel, null)
  assert.equal(time.pending(), 0)
})
test('an unbound sign-in can switch to linking and either party can discard the pending request', async () => {
  const { page, view, open, writes, act, previewCode, agree } = rig()
  await open(true)
  await previewCode()
  const review = view().token
  await act('cancelLink')
  await agree(review)
  assert.equal(view().stage, 'welcome')
  assert.equal(view().account, '')
  const last = writes().at(-1)
  assert.ok(last.url.endsWith('/link/cancel'))
  assert.deepEqual(JSON.parse(last.data), { proof })
  assert.equal(writes().length, 3)
  page.onHide()
})
test('only an explicit verified mode obtains platform proofs, malformed codes do not reach Server', async () => {
  for (const verified of [false, true]) {
    const { page, open, act, writes, view } = rig({ verified })
    await open()
    for (const code of ['ABC01xyz', 'Kabc2345', 'ABCDEF2', '../../abc'])
      await act('previewLink', { code })
    if (!verified) await act('previewLink', { code: 'xyza2345' })
    assert.equal(writes().length, 0)
    assert.notEqual(view().stage, 'linkReview')
    page.onHide()
  }
})
test('invalid or uncacheable responses cannot display an account or an approval', async () => {
  for (const preview of [
    reply(sample),
    reply({ ...sample, proof: 'invalid' }, 200, headers),
    reply({ ...sample, account: 'x@invalid.example' }, 200, headers),
    reply({ ...sample, expires_at: 3121 }, 200, headers),
    reply({ ...sample, session: 'bad' }, 200, headers),
    {
      statusCode: 200,
      header: headers,
      data: bytes('{"account":"bad",' + JSON.stringify(sample).slice(1)),
    },
  ]) {
    const { page, open, view, previewCode } = rig({ preview })
    await open()
    await previewCode()
    assert.equal(view().account, '')
    assert.equal(view().approval, '')
    page.onHide()
  }
  for (const approve of [
    reply({ ...approval, expires_at: 3121 }, 200, headers),
    reply({ ...approval, observed_at: 2999 }, 200, headers),
    reply({ ...approval, approval_code: 'MALFORM0' }, 200, headers),
    reply(approval),
  ]) {
    const { page, open, view, agree, previewCode } = rig({ approve })
    await open()
    await previewCode()
    await agree()
    assert.equal(view().approval, '')
    page.onHide()
  }
})
test('the original two minute window cannot be extended by approval, rollback or a stale tap', async () => {
  for (const rewind of [false, true]) {
    const { page, time, view, open, previewCode, agree, writes } = rig()
    await open()
    await previewCode()
    const old = view().token
    if (rewind) {
      time.advance(-1000)
      await agree()
    } else {
      time.advance(20000)
      await agree()
      assert.equal(view().approval, approval.approval_code)
      time.advance(99000)
    }
    assert.equal(view().approval, '')
    assert.equal(view().account, '')
    assert.equal(view().stage, 'welcome')
    await agree(old)
    assert.equal(writes().filter((r) => r.url.endsWith('/approve')).length, rewind ? 0 : 1)
    page.onHide()
    assert.equal(time.pending(), 0)
  }
})
test('hiding a review invalidates the proof and suppresses an assertion that resolves late', async () => {
  const ready = Promise.withResolvers(),
    hold = Promise.withResolvers()
  let issued = false
  const { page, patches, open, writes, previewCode, agree } = rig({
    provide: async () => {
      if (!issued) {
        issued = true
        return 'initial-code'
      }
      ready.resolve()
      return hold.promise
    },
  })
  await open()
  await previewCode()
  const pending = agree()
  await ready.promise
  page.onHide()
  hold.resolve('late-code')
  await pending
  assert.equal(page.data.accountPanel, null)
  assert.ok(!writes().some((req) => req.url.endsWith('/approve')))
  assert.ok(writes().some((req) => req.url.endsWith('/cancel')))
  assert.ok(!JSON.stringify(patches).includes('late-code'))
})
