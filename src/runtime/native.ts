import { decode, FRAME, JSON_BYTES, length } from '../core/binary'
import { check, Fault } from '../core/fault'
import { MAX_HOST_KEY_BYTES } from '../core/hostkeys'
import { uuid } from '../core/json'
import { isRequest, REQUEST_BYTES } from '../core/network-requests'
import type { Http, NewId, Request, Response } from '../core/server'
import type { Clock, Connection, Events, Frame } from '../core/terminal'
import type { Settings } from './settings'

interface Operation<T> {
  success: (value: T) => void
  fail: () => void
}
interface Reply {
  statusCode: number
  data: ArrayBuffer
  header: Record<string, string>
}
interface Handshake {
  header?: Record<string, string>
}
interface Received {
  data: string | ArrayBuffer
}
interface Socket {
  onOpen(callback: (value: Handshake) => void): void
  onMessage(callback: (value: Received) => void): void
  onClose(callback: () => void): void
  onError(callback: () => void): void
  offOpen?(callback: (value: Handshake) => void): void
  offMessage?(callback: (value: Received) => void): void
  offClose?(callback: () => void): void
  offError?(callback: () => void): void
  send(options: Operation<unknown> & { data: string | ArrayBuffer }): void
  close(options: { code: number }): void
}

// Narrow injection boundary. Tests provide in-memory ports only. Any absent
// capability must stop the operation without a weaker fallback.
export interface Host {
  request(
    options: Operation<Reply> & {
      url: string
      method: Request['method']
      header: Readonly<Record<string, string>>
      data?: string
      responseType: 'arraybuffer'
      dataType: 'text'
      timeout: number
    },
  ): { abort(): void }
  connectSocket(options: Operation<unknown> & { url: string; timeout: number }): Socket
  getRandomValues?(options: Operation<{ randomValues: ArrayBuffer }> & { length: number }): void
}
export interface Services {
  readonly http: Http
  readonly id: NewId
  readonly permits: (url: string) => boolean
  open(url: string): Connection
  release(): void
}

function header(headers: Record<string, string>, key: string) {
  const names = Object.keys(headers).filter((k) => k.toLowerCase() === key)
  check(names.length <= 1)
  if (!names.length) return ''
  const value = headers[names[0]!]
  check(typeof value === 'string')
  return value
}

function response(value: Reply, path: string, method: Request['method']): Response {
  const keys = path.startsWith('/api/v1/host-keys/')
  const network = path === '/api/v1/networks' || path.startsWith('/api/v1/networks/')
  const monitoring = path.startsWith('/api/v1/agent/monitoring/')
  const linking = path.startsWith('/api/v1/auth/mini/link/')
  const sensitive =
    linking ||
    monitoring ||
    network ||
    path.startsWith('/api/v1/auth/signup/') ||
    path === '/api/v1/auth/registration' ||
    path === '/api/v1/auth/mini/login' ||
    path === '/api/v1/account/name'
  const me = path === '/api/v1/auth/me'
  const status = value.statusCode
  check(Number.isInteger(status) && status >= 100 && status < 600)
  // Only this exact mutation defines a typed, pre-commit 503. Other
  // upstream failures remain opaque even if they include JSON.
  const requestError =
    status === 503 && network && method === 'PUT' && isRequest(path.slice('/api/v1'.length))
  const missing =
    requestError ||
    (keys && status === 404) ||
    (sensitive && [400, 403, 404, 409, 412, 429].includes(status))
  if (linking && status === 204) {
    check(
      path === '/api/v1/auth/mini/link/cancel' &&
        value.data instanceof ArrayBuffer &&
        value.data.byteLength === 0,
    )
    return { status, body: '', cacheControl: header(value.header, 'cache-control') }
  }
  if (status === 204 || (status >= 400 && !missing)) return { status, body: '' }
  check((status >= 200 && status < 300) || missing)
  check(
    header(value.header, 'content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json',
  )
  check(
    value.data instanceof ArrayBuffer &&
      (!requestError || value.data.byteLength <= 1024) &&
      value.data.byteLength <=
        (keys
          ? MAX_HOST_KEY_BYTES
          : monitoring
            ? 65536
            : network
              ? method === 'GET' && isRequest(path.slice('/api/v1'.length), true)
                ? REQUEST_BYTES
                : 16384
              : sensitive
                ? 4096
                : 512 * 1024),
  )
  const body = decode(new Uint8Array(value.data))
  if (sensitive || (me && header(value.header, 'cache-control')))
    return { status, body, cacheControl: header(value.header, 'cache-control') }
  if (!keys) return { status, body }
  return {
    status,
    body,
    etag: header(value.header, 'etag'),
    cacheControl: header(value.header, 'cache-control'),
  }
}

function fresh(data: ArrayBuffer): string {
  check(data instanceof ArrayBuffer && data.byteLength === 16, 'unavailable')
  const bytes = new Uint8Array(data).slice()
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return uuid(
    [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
      '-',
    ),
  )
}

// Host cleanup may synchronously raise an error or call us back. Mark state
// closed first and attempt every remaining resource even after one failure.
function dispose(action: () => void) {
  try {
    action()
  } catch {
    /* Local references and callbacks have already been invalidated. */
  }
}

class Channel implements Connection {
  private task: Socket | undefined
  private events: Events | undefined
  private stopped = false
  private pending: (() => void) | undefined
  private readonly detach: (() => void)[] = []

  constructor(
    private readonly host: Host,
    private readonly url: string,
    private readonly tasks: Set<() => void>,
  ) {
    this.tasks.add(this.lost)
  }
  private opened = (res: Handshake) => {
    if (this.stopped) return
    try {
      const fields = res.header ?? {}
      check(!header(fields, 'sec-websocket-protocol') && !header(fields, 'sec-websocket-extensions'))
      this.events?.open()
    } catch {
      this.lost()
    }
  }
  private message = (message: Received) => {
    if (this.stopped) return
    try {
      const data = message.data
      if (typeof data === 'string' && data.length <= JSON_BYTES && length(data) <= JSON_BYTES)
        this.events?.message(data)
      else if (data instanceof ArrayBuffer && data.byteLength <= FRAME)
        this.events?.message(new Uint8Array(data))
      else this.lost()
    } catch {
      this.lost()
    }
  }
  private lost = () => {
    if (this.stopped) return
    const events = this.events
    this.close()
    events?.lost()
  }

  private register(on: () => void, off: () => void) {
    if (this.stopped) return
    // Some bridges deliver an event while the listener is being installed.
    this.detach.push(off)
    on()
  }

  listen(events: Events) {
    check(!this.stopped && !this.events)
    this.events = events
    try {
      const task = this.host.connectSocket({
        url: this.url,
        timeout: 10000,
        success: () => {},
        fail: this.lost,
      })
      if (this.stopped) {
        dispose(() => task.close({ code: 1000 }))
        return
      }
      this.task = task
      this.register(
        () => task.onError(this.lost),
        () => task.offError?.(this.lost),
      )
      this.register(
        () => task.onClose(this.lost),
        () => task.offClose?.(this.lost),
      )
      this.register(
        () => task.onMessage(this.message),
        () => task.offMessage?.(this.message),
      )
      this.register(
        () => task.onOpen(this.opened),
        () => task.offOpen?.(this.opened),
      )
    } catch {
      this.lost()
    }
  }
  send(frame: Frame): Promise<void> {
    const task = this.task
    check(task && !this.stopped && !this.pending, 'closed')
    const data = typeof frame === 'string' ? frame : Uint8Array.from(frame).buffer
    check(typeof data === 'string' ? length(data) <= JSON_BYTES : data.byteLength <= FRAME)
    return new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean) => {
        if (this.pending !== fail) return
        this.pending = undefined
        if (ok) resolve()
        else reject(new Fault('interrupted'))
      }
      const fail = () => finish(false)
      this.pending = fail
      try {
        task.send({ data, success: () => finish(true), fail })
      } catch {
        fail()
      }
    })
  }
  close() {
    if (this.stopped) return
    this.stopped = true
    this.tasks.delete(this.lost)
    this.events = undefined
    this.pending?.()
    const task = this.task
    this.task = undefined
    for (const off of this.detach.splice(0).reverse()) dispose(off)
    if (task) dispose(() => task.close({ code: 1000 }))
  }
}

export function native(host: Host, settings: Settings, clock: Clock): Services {
  const tasks = new Set<() => void>()
  const origin = settings.origin
  const relays = new Set(settings.relays)
  const permits = (url: string) => relays.has(url)
  const id: NewId = () =>
    new Promise((resolve, reject) => {
      let finished = false
      const fail = () => {
        if (!finished) {
          finished = true
          cancel()
          tasks.delete(fail)
          reject(new Fault('unavailable'))
        }
      }
      const cancel = clock.after(5000, fail)
      tasks.add(fail)
      try {
        if (!host.getRandomValues) {
          fail()
          return
        }
        host.getRandomValues({
          length: 16,
          fail,
          success: (result) => {
            if (finished) return
            try {
              const value = fresh(result.randomValues)
              finished = true
              cancel()
              tasks.delete(fail)
              resolve(value)
            } catch {
              fail()
            }
          },
        })
      } catch {
        fail()
      }
    })
  const http: Http = (request) =>
    new Promise((resolve, reject) => {
      if (/^\/api\/v1\/agent\/(?:routes|devices)\?/.test(request.path)) {
        const query = request.path.slice(request.path.indexOf('?') + 1)
        check(
          request.method === 'GET' &&
            (query === 'online=1' || (query.startsWith('after=') && uuid(query.slice(6)))),
        )
      } else if (request.path.startsWith('/api/v1/agent/monitoring/')) {
        const binding = /^\/api\/v1\/agent\/monitoring\/([0-9a-f-]{36})(.*)$/.exec(request.path)
        check(binding && uuid(binding[1]))
        check(
          request.method === 'GET'
            ? /^\?period=(hour|day|week)(&before=[1-9][0-9]{0,18})?$/.test(binding[2]!)
            : request.method === 'PUT' && binding[2] === '',
        )
      } else check(/^\/api\/v1\/[a-z0-9/?=_-]+$/.test(request.path) && !request.path.includes('//'))
      let task: { abort(): void } | undefined
      let aborted = false
      let finished = false
      const close = () => {
        finished = true
        clear()
        tasks.delete(abort)
      }
      const fail = () => {
        if (!finished) {
          close()
          reject(new Error('network'))
        }
      }
      const abort = () => {
        if (finished) return
        aborted = true
        fail()
        dispose(() => task?.abort())
      }
      const clear = clock.after(12000, abort)
      // A final revocation survives page cleanup for at most the same deadline.
      const forgetLink = request.method === 'POST' && request.path === '/api/v1/auth/mini/link/cancel'
      if (request.method !== 'DELETE' && !forgetLink) tasks.add(abort)
      try {
        task = host.request({
          url: origin + request.path,
          method: request.method,
          header: request.headers,
          ...(request.body === undefined ? {} : { data: request.body }),
          responseType: 'arraybuffer',
          dataType: 'text',
          timeout: 12000,
          success: (value) => {
            if (finished) return
            close()
            try {
              resolve(response(value, request.path, request.method))
            } catch {
              reject(new Fault())
            }
          },
          fail,
        })
        if (aborted) dispose(() => task?.abort())
      } catch {
        fail()
      }
    })
  return {
    http,
    id,
    permits,
    open(url) {
      check(permits(url), 'unapproved')
      return new Channel(host, url, tasks)
    },
    release() {
      for (const stop of Array.from(tasks)) dispose(stop)
    },
  }
}
