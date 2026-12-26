import assert from 'node:assert/strict'
import { clock, grant, endpoint } from './shared.mjs'
import { fakeSocket, reply, settings } from './ports.mjs'
import { user, host, identity, capability, observed, standby, entitlements } from './catalog.mjs'
import runtime from '../dist/runtime/page.js'

export const select = (id) => ({ currentTarget: { dataset: { id } } })
export const touch = (key) => ({ currentTarget: { dataset: { key } } })
export const input = (value) => ({ detail: { value } })
export function scenario({ configured = true, respond, manual = false, proof } = {}) {
  const time = clock(),
    requests = [],
    sockets = [],
    rendered = [],
    patches = []
  let seed = 1
  const ports = {
    request(req) {
      requests.push(req)
      assert.ok(req.url.startsWith(settings.origin + '/api/v1/'))
      const path = req.url.slice(settings.origin.length + '/api/v1/'.length)
      const custom = respond?.(path, req)
      if (custom === false)
        return {
          abort() {
            req.fail()
          },
        }
      const result =
        custom ??
        {
          ['host-keys/' + host.id]: reply({ error: { code: 'not_found' } }, 404),
          'auth/me': reply(user),
          devices: reply({ items: [host], next_cursor: null }),
          identities: reply({ items: [identity], next_cursor: null }),
          'agent/devices': reply({ enabled: true, items: [observed] }),
          'agent/routes': reply({ items: [standby] }),
          'account/membership': reply(entitlements),
          'sessions/capabilities': reply({ items: [capability] }),
          sessions: reply(grant, 201),
          ['sessions/' + grant.session_id]: reply(null, 204),
        }[path]
      if (result === undefined) throw Error('unexpected URL')
      req.success(result)
      return {
        abort() {
          throw Error('already delivered')
        },
      }
    },
    getRandomValues({ success, length }) {
      const randomValues = new Uint8Array(length).fill(seed++).buffer
      success({ randomValues })
    },
    connectSocket({ url }) {
      assert.equal(url, endpoint)
      const socket = fakeSocket()
      sockets.push(socket)
      return socket.task
    },
  }
  const page = {
    ...runtime.createPage(ports, configured ? settings : null, time, proof),
    setData(patch, done) {
      patches.push(patch)
      Object.assign(this.data, patch)
      if (done) {
        if (manual) rendered.push(done)
        else done()
      }
    },
  }
  page.onLoad()
  return { page, time, requests, sockets, rendered, patches }
}
