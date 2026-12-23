import assert from 'node:assert/strict'
import test from 'node:test'
import { ids, tick } from './shared.mjs'
import { host, identity, user, observed } from './catalog.mjs'
import { scenario, select } from './scenario.mjs'
import { reply } from './ports.mjs'

const idPath = 'identities/' + identity.id
const devicePath = 'devices/' + host.id
async function start(respond) {
  const app = scenario({
    respond(path, req) {
      const custom = respond?.(path, req)
      if (custom !== undefined) return custom
      if (path !== idPath && path !== devicePath) return
      const item = path === idPath ? identity : host
      if (req.method === 'GET') return reply(item)
      return reply({ ...item, ...JSON.parse(req.data), version: item.version + 1 })
    },
  })
  const { page, requests } = app
  await page.onShow()
  const editor = () => page.data.editor
  const act = (action, id, token = editor()?.token) =>
    page.editAction({ currentTarget: { dataset: { token, action, id } } })
  const type = (field, value, token = editor()?.token) =>
    page.editValue({ currentTarget: { dataset: { token, field } }, detail: { value } })
  return { ...app, editor, act, type, writes: () => requests.filter((req) => req.method === 'PUT') }
}

test('host edit requires an immutable review, blocks other actions and restores the owner list', async () => {
  const { page, editor, act, type, writes, sockets, patches } = await start()
  page.editHost(select(observed.device_id))
  page.editHost(select(ids[18]))
  assert.equal(editor(), null)
  page.search({ detail: { value: 'Alpha' } })
  page.favorite(select(host.id))
  page.editHost(select(host.id))
  page.open(select(host.id))
  page.refresh()
  await page.personal()
  page.identities()
  await tick()
  assert.equal(sockets.length, 0)
  assert.equal(editor().mode, 'devices')
  assert.equal(editor().form.host, host.host)
  assert.ok(editor().selected.includes(identity.username))
  await act('save')
  await act('preview')
  assert.match(editor().note, /尚未修改/)
  type('name', 'Scoped role')
  type('host', 'SERVEr.invalid')
  type('tags', 'red,green\n中文')
  type('group', 'Lab')
  type('port', '2222')
  type('__proto__', 'test-secret')
  type('password', 'test-secret')
  const before = editor().token
  await act('preview')
  const token = editor().token
  assert.equal(editor().stage, 'review')
  assert.equal(writes().length, 0)
  type('name', 'false', before)
  await act('revise')
  await act('preview')
  await act('save', '', token)
  assert.equal(writes().length, 0)
  await Promise.all([act('save'), act('save')])
  assert.equal(editor().stage, 'saved')
  assert.equal(writes().length, 1)
  assert.deepEqual(JSON.parse(writes()[0].data), {
    name: 'Scoped role',
    host: 'server.invalid',
    port: 2222,
    group: 'Lab',
    tags: ['red,green', '中文'],
    identity_id: identity.id,
  })
  await act('back')
  assert.equal(editor(), null)
  assert.equal(page.data.query, 'Alpha')
  assert.equal(page.data.rows[0].favorite, true)
  assert.ok(!JSON.stringify(patches).includes(user.csrf_token))
  assert.ok(!JSON.stringify(patches).includes('test-secret'))
  page.onUnload()
})

test('the bounded identity picker preserves drafts and rejects previous page selections', async () => {
  const items = Array.from({ length: 19 }, (_, i) => ({
    ...identity,
    id: ids[i],
    name: 'Entry ' + i,
  }))
  const { page, editor, act, type, writes } = await start((path) =>
    path === 'identities' ? reply({ items, next_cursor: null }) : undefined,
  )
  page.editHost(select(host.id))
  type('name', 'New record')
  await act('pick')
  assert.equal(editor().choices.length, 8)
  assert.equal(editor().pages, 3)
  const old = editor().choices[0].key
  await act('next')
  await act('choose', old)
  assert.equal(editor().mode, 'pick')
  type('query', 'Entry 18')
  assert.equal(editor().choices.length, 1)
  await act('choose', editor().choices[0].key)
  assert.equal(editor().form.name, 'New record')
  assert.match(editor().selected, /Entry 18/)
  await act('pick')
  await act('back')
  await act('unlink')
  await act('preview')
  await act('save')
  assert.equal(JSON.parse(writes()[0].data).identity_id, null)
  page.onHide()
  assert.equal(page.data.editor, null)
})

test('editing a login descriptor shows affected references and supports both accepted kinds only', async () => {
  const { page, editor, act, type, writes } = await start()
  page.identities()
  assert.equal(editor().mode, 'list')
  await act('choose', editor().choices[0].key)
  assert.equal(editor().mode, 'identities')
  assert.match(editor().info, /关联 1 台/)
  type('username', 'old login')
  await act('preview')
  assert.equal(editor().stage, 'draft')
  type('username', 'owner')
  type('name', 'Metadata')
  await act('password')
  await act('arbitrary')
  await act('preview')
  assert.ok(editor().fields.some((field) => field.text === '密码'))
  await act('save')
  assert.equal(editor().stage, 'saved')
  assert.deepEqual(JSON.parse(writes()[0].data), {
    username: 'owner',
    name: 'Metadata',
    kind: 'password',
  })
  assert.equal(writes()[0].header['If-Match'], '"3"')
  page.onHide()
})

test('version conflict retains a draft with explicit discard, without a second write', async () => {
  const { page, editor, act, type, writes } = await start((_, r) =>
    r.method === 'PUT' ? reply({}, 412) : undefined,
  )
  page.editHost(select(host.id))
  type('name', 'My draft')
  await act('preview')
  await act('save')
  assert.equal(editor().stage, 'conflict')
  assert.equal(editor().form.name, 'My draft')
  await act('save')
  await act('check')
  await act('back')
  assert.equal(editor().discard, true)
  await act('resume')
  assert.equal(editor().discard, false)
  assert.equal(editor().form.name, 'My draft')
  await act('back')
  await act('discard')
  assert.equal(editor(), null)
  assert.ok(!JSON.stringify(page.data).includes('My draft'))
  assert.equal(writes().length, 1)
  page.onUnload()
})

test('transport timeout remains uncertain and a manual GET alone can verify the result', async () => {
  let written
  const app = await start((path, r) => {
    if (path !== devicePath) return
    if (r.method === 'PUT') {
      written = { ...host, ...JSON.parse(r.data), version: host.version + 1 }
      return false
    }
    return reply(written)
  })
  const { page, editor, act, type, time, writes } = app
  page.editHost(select(host.id))
  type('name', 'Unconfirmed')
  await act('preview')
  const first = act('save')
  await tick()
  assert.equal(editor().stage, 'saving')
  await act('back')
  time.advance(12000)
  await first
  assert.equal(editor().stage, 'uncertain')
  await act('save')
  assert.equal(writes().length, 1)
  await act('check')
  assert.equal(editor().stage, 'saved')
  assert.equal(writes().length, 1)
  page.onHide()
  assert.equal(time.pending(), 0)
})

test('invalid fields and a definite rejection preserve editable text until explicit removal', async () => {
  const { page, editor, act, type, writes } = await start((_, r) =>
    r.method === 'PUT' ? reply({}, 400) : undefined,
  )
  page.editHost(select(host.id))
  for (const p of ['00', '1e2', '65536', '22junk', '０２']) {
    type('port', p)
    await act('preview')
    assert.equal(editor().stage, 'draft')
    assert.match(editor().note, /端口/)
  }
  type('port', '2222')
  type('tags', 'new\ntwo\nnew')
  await act('preview')
  assert.match(editor().note, /重复/)
  type('tags', 'X'.repeat(2050))
  await act('preview')
  assert.match(editor().note, /太长/)
  type('tags', 'correct')
  assert.equal(writes().length, 0)
  await act('preview')
  await act('save')
  assert.equal(editor().stage, 'draft')
  assert.equal(editor().form.tags, 'correct')
  assert.equal(writes().length, 1)
  await act('back')
  await act('discard')
  assert.equal(editor(), null)
  page.onHide()
})

test('expiry and background transitions wipe live forms and suppress late responses', async () => {
  for (const phase of ['background', 'auth', 'csrf']) {
    let late
    const { page, editor, act, type, time } = await start((_, r) => {
      if (r.method !== 'PUT') return
      if (phase === 'background') {
        late = r
        return false
      }
      return reply({}, phase === 'auth' ? 401 : 403)
    })
    page.editHost(select(host.id))
    type('group', 'Transient')
    await act('preview')
    const pending = act('save')
    await tick()
    if (phase === 'background') {
      page.onHide()
      late.success(reply({ ...host, group: 'Transient', version: host.version + 1 }))
    }
    await pending
    assert.equal(page.data.stage, phase === 'background' ? 'offline' : 'expired')
    assert.equal(editor(), null)
    assert.equal(page.data.rows.length, 0)
    assert.ok(!JSON.stringify(page.data).includes('Transient'))
    assert.equal(time.pending(), 0)
    page.onUnload()
  }
})
