import { ids, endpoint, grant } from './shared.mjs'
import api from '../dist/core/server.js'
import { user, host, identity, capability, observed, standby, entitlements } from './catalog.mjs'

export function response(value, status = 200) {
  return { status, body: JSON.stringify(value) }
}
export function peer(custom = () => undefined) {
  const calls = []
  let invalidated = 0
  const http = async (request) => {
    calls.push(request)
    const result = custom(request)
    if (result !== undefined) return result
    switch (request.path) {
      case '/api/v1/host-keys/' + host.id:
        return response({ error: { code: 'not_found' } }, 404)
      case '/api/v1/auth/me':
        return response(user)
      case '/api/v1/devices':
        return response({ items: [host], next_cursor: null })
      case '/api/v1/identities':
        return response({ items: [identity], next_cursor: null })
      case '/api/v1/agent/devices':
        return response({ enabled: true, items: [observed] })
      case '/api/v1/agent/routes':
        return response({ items: [standby] })
      case '/api/v1/account/membership':
        return response(entitlements)
      case '/api/v1/sessions/capabilities':
        return response({ items: [capability] })
      case '/api/v1/sessions':
        return response(grant, 201)
      default:
        if (request.method === 'DELETE') return { status: 204, body: '' }
    }
    throw new Error('unexpected request')
  }
  return {
    client: new api.Server(
      http,
      (url) => url === endpoint,
      async () => ids[8],
      () => invalidated++,
    ),
    calls,
    invalidated: () => invalidated,
  }
}
