import { advance, count, decode, JSON_BYTES } from '../binary'
import { check } from '../fault'
import { atMost, MAX_CHUNK, MAX_LIST, type Issued } from './wire'

// This is a trusted streaming port. A platform must independently guarantee
// no cookie jar, caching, redirects, retries or credential forwarding. It must
// interrupt pending I/O on stop, read sequentially and never log raw errors.
export interface Stop {
  readonly aborted: boolean
  listen(cancel: () => void): () => void
  check(): void
}
export class Lifetime implements Stop {
  private ended = false
  private handlers = new Set<() => void>()
  constructor(private readonly valid: () => void) {}
  get aborted() {
    return this.ended
  }
  listen(cancel: () => void) {
    if (this.ended) {
      cancel()
      return () => {}
    }
    this.handlers.add(cancel)
    return () => {
      this.handlers.delete(cancel)
    }
  }
  check() {
    check(!this.ended, 'interrupted')
    this.valid()
  }
  close() {
    if (this.ended) return
    this.ended = true
    for (const cancel of this.handlers) {
      try {
        cancel()
      } catch {
        /* Dispose every participant even if another adapter failed. */
      }
    }
    this.handlers.clear()
  }
}

export interface Reader {
  read(stop: Stop): Promise<Uint8Array | null>
  close(): void
}
export interface Stage {
  write(part: Uint8Array, stop: Stop): Promise<void>
  // Only publish a complete staged file. Never overwrite an existing file.
  publish(): Promise<'created' | 'exists'>
  discard(): Promise<void>
}
export interface Response extends Reader {
  readonly status: number
  readonly redirected: boolean
  readonly headers: readonly (readonly [string, string])[]
}
export interface DataRequest {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly method: 'GET' | 'PUT'
  readonly read?: () => Promise<Uint8Array | null>
}
export type Exchange = (request: DataRequest, stop: Stop) => Promise<Response>

async function next(source: Reader, stop: Stop) {
  stop.check()
  const part = await source.read(stop)
  stop.check()
  check(
    part === null ||
      (part instanceof Uint8Array && part.byteLength > 0 && part.byteLength <= MAX_CHUNK),
  )
  return part
}

// Never release the last chunk until EOF is verified. This also covers a
// growing file. Zero-length input is checked before opening any PUT.
export class Upload {
  private transferred = '0'
  private done = false
  private active = false
  private failed = false
  constructor(
    private readonly source: Reader,
    readonly bytes: string,
    private readonly stop: Stop,
    private readonly moved: () => void,
  ) {
    count(bytes)
  }
  get complete() {
    return this.done
  }
  async prepare() {
    if (this.bytes === '0') {
      check((await next(this.source, this.stop)) === null)
      this.done = true
    }
  }
  async read(): Promise<Uint8Array | null> {
    this.stop.check()
    check(!this.active && !this.failed)
    if (this.done) return null
    this.active = true
    try {
      const part = await next(this.source, this.stop)
      check(part !== null)
      const total = advance(this.transferred, part.byteLength)
      check(atMost(total, this.bytes))
      const stable = new Uint8Array(part)
      if (total === this.bytes) {
        check((await next(this.source, this.stop)) === null)
        this.done = true
      }
      this.transferred = total
      this.moved()
      return stable
    } catch (error) {
      this.failed = true
      throw error
    } finally {
      this.active = false
    }
  }
}

const octets = 'application/octet-stream'
const json = 'application/json'
export function request(grant: Issued, upload?: Upload): DataRequest {
  check((grant.operation === 'upload') === !!upload)
  const headers = {
    Authorization: 'Bearer ' + grant.ticket,
    Accept: grant.operation === 'download' ? octets : json,
  }
  const url = grant.relay_url
  if (!upload) return { method: 'GET', url, headers }
  return {
    method: 'PUT',
    url,
    headers: { ...headers, 'Content-Type': octets, 'Content-Length': upload.bytes },
    read: () => upload.read(),
  }
}

export function inspect(response: Response, grant: Issued) {
  check(response.status === 200 && response.redirected === false)
  const headers = new Map<string, string>()
  check(response.headers.length <= 96)
  for (const [key, value] of response.headers) {
    const name = key.toLowerCase()
    check(/^[a-z0-9-]{1,128}$/.test(name) && !headers.has(name))
    check(typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value))
    headers.set(name, value)
  }
  for (const name of [
    'content-range',
    'content-encoding',
    'transfer-encoding',
    'location',
    'set-cookie',
  ])
    check(!headers.has(name))
  const bytes = count(headers.get('content-length'))
  const type = headers.get('content-type')?.toLowerCase()
  const id = headers.get('x-dn7-transfer-id')
  if (grant.operation === 'download') check(type === octets && id === grant.transfer_id)
  else {
    check(type?.split(';')[0]?.trim() === json && (id === undefined || id === grant.transfer_id))
    check(atMost(bytes, String(grant.operation === 'list' ? MAX_LIST : JSON_BYTES)))
  }
  return bytes
}

export async function stream(
  source: Reader,
  expected: string,
  stop: Stop,
  write: (part: Uint8Array) => Promise<void>,
  progress: (bytes: string) => void,
) {
  let total = '0'
  for (;;) {
    const part = await next(source, stop)
    if (part === null) break
    total = advance(total, part.byteLength)
    check(atMost(total, expected))
    await write(part)
    stop.check()
    progress(total)
  }
  check(total === expected)
}

export async function readJSON(source: Reader, expected: string, stop: Stop, moved: () => void) {
  check(atMost(count(expected), String(MAX_LIST)))
  const bytes = new Uint8Array(Number(expected))
  let cursor = 0
  try {
    await stream(
      source,
      expected,
      stop,
      async (part) => {
        bytes.set(part, cursor)
        cursor += part.byteLength
      },
      moved,
    )
    return decode(bytes)
  } finally {
    bytes.fill(0)
  }
}
