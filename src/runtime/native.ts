import { decode, FRAME, JSON_BYTES, length } from '../core/binary'
import { check, Fault } from '../core/fault'
import { uuid } from '../core/json'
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

function response(value: Reply): Response {
  const status = value.statusCode
  check(Number.isInteger(status) && status >= 100 && status < 600)
  if (status === 204 || status >= 400) return { status, body: '' }
  check(status >= 200 && status < 300)
  check(
    header(value.header, 'content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json',
  )
  check(value.data instanceof ArrayBuffer && value.data.byteLength <= 512 * 1024)
  return { status, body: decode(new Uint8Array(value.data)) }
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

class Channel implements Connection {
  private task: Socket | undefined
  private events: Events | undefined
  private stopped = false
  private pending: (() => void) | undefined

  constructor(
    private readonly host: Host,
    private readonly url: string,
  ) {}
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
    if (!this.stopped) this.events?.lost()
  }

  listen(events: Events) {
    check(!this.stopped && !this.events)
    this.events = events
    const task = this.host.connectSocket({
      url: this.url,
      timeout: 10000,
      success: () => {},
      fail: this.lost,
    })
    if (this.stopped) {
      task.close({ code: 1000 })
      return
    }
    this.task = task
    task.onError(this.lost)
    task.onClose(this.lost)
    task.onMessage(this.message)
    task.onOpen(this.opened)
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
    this.events = undefined
    this.pending?.()
    const task = this.task
    this.task = undefined
    if (!task) return
    try {
      task.offOpen?.(this.opened)
      task.offMessage?.(this.message)
      task.offError?.(this.lost)
      task.offClose?.(this.lost)
    } finally {
      task.close({ code: 1000 })
    }
  }
}

export function native(host: Host, settings: Settings, clock: Clock): Services {
  const tasks = new Set<() => void>()
  const permits = (url: string) => settings.relays.includes(url)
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
      check(/^\/api\/v1\/[a-z0-9/?=_-]+$/.test(request.path) && !request.path.includes('//'))
      let task: { abort(): void } | undefined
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
        fail()
        try {
          task?.abort()
        } catch {
          /* The local operation is already closed. */
        }
      }
      const clear = clock.after(12000, abort)
      // A final revocation survives page cleanup for at most the same deadline.
      if (request.method !== 'DELETE') tasks.add(abort)
      try {
        task = host.request({
          url: settings.origin + request.path,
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
              resolve(response(value))
            } catch {
              reject(new Fault())
            }
          },
          fail,
        })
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
      return new Channel(host, url)
    },
    release() {
      for (const stop of Array.from(tasks)) stop()
    },
  }
}
