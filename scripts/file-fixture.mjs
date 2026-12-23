// Real HTTPS only to the private transfer role of DN7 Relay's local lab.
// Unlike the page adapter, this transport has no access to account cookies.
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { randomUUID } from 'node:crypto'
import { link, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Condition, settings, verify } from './terminal-fixture.mjs'
import wire from '../dist/core/transfer/wire.js'

export function exchangeFor({ origin, ca, leaf }, live) {
  const used = new Set()
  return async (query, stop) => {
    stop.check()
    verify(live() && origin === 'https://127.0.0.1:17445', 'live file laboratory')
    const url = new URL(query.url)
    verify(
      url.origin === origin &&
        query.url === origin + url.pathname &&
        /^\/transfer\/v1\/(list|download|upload)\/[a-f0-9-]{36}$/.test(url.pathname),
      'isolated transfer path',
    )
    const put = url.pathname.startsWith('/transfer/v1/upload/')
    verify(query.method === (put ? 'PUT' : 'GET') && !!query.read === put, 'transfer method')
    const names = Object.keys(query.headers).sort()
    verify(
      names.join(',') ===
        (put ? 'Accept,Authorization,Content-Length,Content-Type' : 'Accept,Authorization'),
      'no account headers',
    )
    verify(!used.has(url.pathname), 'single transfer request')
    used.add(url.pathname)
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: 17445,
          method: query.method,
          path: url.pathname,
          agent: false,
          ca,
          minVersion: 'TLSv1.3',
          rejectUnauthorized: true,
          checkServerIdentity(name, cert) {
            return (
              checkServerIdentity(name, cert) ??
              (cert.raw.equals(leaf) ? undefined : new Condition('file certificate'))
            )
          },
          headers: { ...query.headers, Origin: settings.origin },
        },
        (res) => {
          const headers = []
          for (let i = 0; i < res.rawHeaders.length; i += 2)
            headers.push([res.rawHeaders[i], res.rawHeaders[i + 1]])
          const cursor = res[Symbol.asyncIterator]()
          let pending
          resolve({
            status: res.statusCode,
            redirected: false,
            headers,
            async read() {
              if (!pending?.length) {
                const { done, value } = await cursor.next()
                if (done) {
                  verify(res.complete, 'complete file HTTP body')
                  return null
                }
                pending = value
              }
              const part = pending.subarray(0, wire.MAX_CHUNK)
              pending = pending.subarray(part.length)
              return part
            },
            close() {
              remove()
              res.destroy()
              req.destroy()
            },
          })
        },
      )
      req.on('error', reject)
      const remove = stop.listen(() => {
        const error = new Condition('cancelled file I/O')
        req.destroy(error)
        reject(error)
      })
      async function send() {
        if (query.read)
          for (;;) {
            stop.check()
            const chunk = await query.read()
            if (!chunk) break
            stop.check()
            await new Promise((yes, no) => req.write(chunk, (error) => (error ? no(error) : yes())))
          }
        req.end()
      }
      void send().catch((error) => {
        remove()
        req.destroy()
        reject(error)
      })
    })
  }
}

export function source(bytes) {
  let offset = 0
  let closed = false
  return {
    async read(stop) {
      stop.check()
      verify(!closed, 'reader closed')
      if (offset === bytes.length) return null
      const part = bytes.subarray(offset, offset + wire.MAX_CHUNK)
      offset += part.length
      return part
    },
    close() {
      closed = true
    },
  }
}

// The test controls both paths inside one new private directory. Only a
// successful hard link can publish; it cannot replace an existing destination.
export async function staging(dir, name) {
  const temp = join(dir, randomUUID())
  const destination = join(dir, name)
  const handle = await open(temp, 'wx', 0o600)
  let closed = false
  async function close() {
    if (!closed) {
      await handle.close()
      closed = true
    }
  }
  return {
    async write(bytes, stop) {
      let offset = 0
      while (offset < bytes.length) {
        stop.check()
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
        verify(bytesWritten > 0, 'staged write')
        offset += bytesWritten
      }
    },
    async publish() {
      await handle.sync()
      await close()
      try {
        await link(temp, destination)
      } catch (error) {
        if (error.code === 'EEXIST') return 'exists'
        throw error
      }
      await unlink(temp)
      return 'created'
    },
    async discard() {
      await close()
      await unlink(temp)
    },
  }
}
