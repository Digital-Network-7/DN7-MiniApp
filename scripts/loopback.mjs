// Node-only disposable account fixture. Never bundled in the native client.
import runtime from '../dist/runtime/page.js'
import timers from '../dist/runtime/timers.js'

export const origin = 'http://localhost:5173'
export function verify(ok, label) {
  if (!ok) throw new Error(label)
}

export function loopback(base, cookie) {
  verify(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(base), 'expected loopback Server')
  verify(typeof cookie === 'string' && cookie.length < 512, 'expected test session')
  return async (request, signal) => {
    const target = new URL(base + request.path)
    verify(
      target.origin === base && target.pathname.startsWith('/api/v1/'),
      'unexpected loopback target',
    )
    const response = await fetch(target, {
      method: request.method,
      headers: { ...request.headers, Origin: origin, Cookie: cookie },
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
        : AbortSignal.timeout(6000),
      body: request.body,
    })
    const data = await response.arrayBuffer()
    return {
      status: response.status,
      body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data),
      etag: response.headers.get('etag') ?? '',
      cacheControl: response.headers.get('cache-control') ?? '',
      data,
      type: response.headers.get('content-type'),
    }
  }
}

export function createPage(accountTransport) {
  const settings = { origin: 'https://loopback-fixture.example.invalid', relays: [] }
  const host = {
    request(options) {
      const abort = new AbortController()
      verify(options.url.startsWith(settings.origin + '/api/v1/'), 'unexpected request origin')
      const path = options.url.slice(settings.origin.length)
      void accountTransport(
        { path, method: options.method, headers: options.header, body: options.data },
        abort.signal,
      ).then(
        (response) =>
          options.success({
            statusCode: response.status,
            data: response.data,
            header: {
              'Content-Type': response.type,
              ETag: response.etag,
              'Cache-Control': response.cacheControl,
            },
          }),
        options.fail,
      )
      return { abort: () => abort.abort() }
    },
  }
  const page = {
    ...runtime.createPage(host, settings, timers.clock),
    setData(patch, done) {
      Object.assign(this.data, patch)
      done?.()
    },
  }
  return page
}
