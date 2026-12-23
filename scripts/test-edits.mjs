// Two disposable loopback accounts supplied by test-server.mjs. No secret
// fields or external destinations can enter the native adapter.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import api from '../dist/core/server.js'
import { verify, createPage } from './loopback.mjs'

async function edit(transport) {
  const client = new api.Server(
    transport,
    () => false,
    async () => randomUUID(),
  )
  await client.load()
  return client.inventory()
}
function fields({ id, version, ...values }) {
  return values
}
export async function exerciseEdits(owner, other, host, identity) {
  const next = {
    ...fields(host),
    name: 'Edited',
    group: 'Group 2',
    tags: ['one,two', 'three'],
    port: 2222,
  }
  const fail = async (resource, record, body, status, identity = other, wrong = false) => {
    const result = await identity.replace(resource, record.id, record.version, body, wrong)
    verify(result.status === status, 'expected isolated edit refusal')
  }
  await fail('devices', host, next, 404)
  await fail('identities', identity, fields(identity), 404)
  await fail('devices', host, next, 403, owner, true)
  const foreign = await other.create('identities', { ...fields(identity), name: 'Other' })
  await fail('devices', host, { ...next, identity_id: foreign.id }, 409, owner)
  await fail('identities', identity, { ...fields(identity), private_key: 'unsupported' }, 400, owner)
  const contenders = await Promise.all([edit(owner.transport), edit(owner.transport)])
  const final = await Promise.allSettled(
    contenders.map((book, index) => {
      const review = book.prepare('devices', host.id, { ...next, name: 'Winner ' + index })
      return book.commit(review)
    }),
  )
  verify(
    final.filter((r) => r.status === 'fulfilled').length === 1 &&
      final.filter((r) => r.status === 'rejected' && r.reason?.problem === 'conflict').length === 1,
    'concurrent edit lost update',
  )
  for (const book of contenders) book.close()

  let count = 0
  const recovery = await edit(async (req) => {
    const reply = await owner.transport(req)
    if (req.method === 'PUT') {
      count++
      verify(reply.status === 200, 'ambiguous edit must commit upstream')
      throw Error('test response discarded')
    }
    return reply
  })
  const chosen = recovery.host(host.id)
  verify(
    chosen.version === host.version + 1 && chosen.tags[0] === 'one,two' && chosen.port === 2222,
    'exact host revision',
  )
  const proposal = recovery.prepare('devices', host.id, { ...next, host: '0:0:0:0:0:ffff:c000:201' })
  await assert.rejects(recovery.commit(proposal), { problem: 'uncertain' })
  await assert.rejects(recovery.commit(proposal), { problem: 'closed' })
  const checked = await recovery.reconcile()
  verify(checked.record.host === '::ffff:192.0.2.1' && count === 1, 'single-write reconciliation')
  recovery.close()

  let active = owner.transport
  const rotated = await edit((req) => active(req))
  active = other.transport
  const input = { name: 'Public label', username: 'owner', kind: 'password' }
  await assert.rejects(rotated.commit(rotated.prepare('identities', identity.id, input)), {
    problem: 'wrong-session',
  })
  rotated.close()
  const identityBook = await edit(owner.transport)
  verify(identityBook.linked(identity.id) === 101, 'identity association count')
  const saved = await identityBook.commit(identityBook.prepare('identities', identity.id, input))
  verify(
    saved.record.kind === 'password' && saved.record.version === identity.version + 1,
    'descriptor edit',
  )
  identityBook.close()
  const loaded = await owner.client.load()
  verify(loaded.identities.length === 1 && loaded.identities[0].name === 'Public label', 'edit scope')
  verify(
    loaded.devices.find((d) => d.id === host.id)?.host === '::ffff:192.0.2.1',
    'canonical address',
  )
}
export async function exercisePageEdits(owner, other) {
  let active = owner.transport,
    missing = true,
    puts = 0
  const page = createPage(async (request, signal) => {
    const response = await active(request, signal)
    if (request.method === 'PUT') {
      puts++
      if (missing && response.status === 200) {
        missing = false
        throw Error('test response discarded')
      }
    }
    return response
  })
  page.onLoad()
  await page.onShow()
  const view = () => page.data.editor
  const action = (action, id) =>
    page.editAction({ currentTarget: { dataset: { token: view().token, action, id } } })
  const change = (field, value) =>
    page.editValue({ currentTarget: { dataset: { token: view().token, field } }, detail: { value } })
  const editFirst = () => page.editHost({ currentTarget: { dataset: { id: page.data.rows[0].id } } })
  editFirst()
  change('name', 'Temporary device')
  await action('preview')
  await action('save')
  verify(view().stage === 'uncertain' && puts === 1, 'mobile lost response')
  await action('check')
  verify(view().stage === 'saved' && puts === 1, 'mobile GET-only verification')
  await action('back')
  verify(page.data.rows[0].name === 'Temporary device', 'mobile host refresh')
  page.identities()
  await action('choose', view().choices[0].key)
  change('username', 'revised')
  await action('preview')
  const [original] = (await owner.client.load()).identities
  const newer = { ...fields(original), name: 'Changed elsewhere' }
  const updated = await owner.replace('identities', original.id, original.version, newer)
  verify(updated.status === 200, 'concurrent mobile edit')
  await action('save')
  verify(view().stage === 'conflict' && view().form.username === 'revised', 'mobile retained draft')
  await action('back')
  await action('discard')
  verify(!view() && puts === 2, 'mobile conflict cleanup')
  editFirst()
  change('name', 'Unsaved metadata')
  await action('preview')
  active = other.transport
  await action('save')
  verify(
    puts === 2 && page.data.stage === 'expired' && !view() && !page.data.rows.length,
    'mobile editor rotation',
  )
  page.onUnload()
}
