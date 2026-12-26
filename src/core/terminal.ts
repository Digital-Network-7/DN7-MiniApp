import { advance, chunks, FRAME, INPUT, WINDOW } from './binary'
import { check, problem, type Problem } from './fault'
import { uuid } from './json'
import type { Authority, NewId } from './server'
import { encodeClient, relay, size, type Grant, type Reason, type RelayCode, type Size } from './wire'

export type Frame = string | Uint8Array
export interface Events {
  open(): void
  message(frame: Frame): void
  lost(): void
}
export interface Connection {
  listen(events: Events): void
  send(frame: Frame): Promise<void>
  close(): void
}
export interface Clock {
  now(): number
  after(ms: number, job: () => void): () => void
}
export type Phase =
  | { kind: 'idle' | 'authorizing' | 'connecting' | 'attaching' | 'active' | 'closing' }
  | { kind: 'failed'; issue: Problem | RelayCode }
  | { kind: 'closed'; reason: Reason; exitCode?: number }
export interface Options {
  initial: Size
  authority: Authority
  id: NewId
  clock: Clock
  open: (url: string) => Connection
  present: (data: Uint8Array) => Promise<void>
  changed: (phase: Phase) => void
}
interface Send {
  frame: Frame
  bytes: number
  resize?: boolean
}
const MAX_ENTRIES = 1024
const STALL = 15000
const INPUT_HOLD_MS = 1000

// A Terminal is single-use. All async completions belong to this instance.
// A fresh connection requires a fresh authority request and an explicit action.
export class Terminal {
  private phase: Phase = { kind: 'idle' }
  private done = false
  private channel: Connection | undefined
  private authorization: Grant | undefined
  private session: string | undefined
  private grantedAt = 0
  private correlation: string | undefined
  private setup: (() => void) | undefined
  private ackTimer: (() => void) | undefined
  private writing: (() => void) | undefined
  private rendering: (() => void) | undefined
  private pending: Send[] = []
  private inputBytes = 0
  private recentInput = 0
  private inputTimer: (() => void) | undefined
  private output: Uint8Array[] = []
  private outstanding = 0
  private consumed = '0'
  private credit = 0
  private acknowledge = false
  private remoteExit: Extract<Phase, { kind: 'closed' }> | undefined
  private readonly initial: Size

  constructor(private readonly options: Options) {
    this.initial = size(options.initial)
  }
  state() {
    return this.phase
  }
  private set(phase: Phase) {
    this.phase = phase
    this.options.changed(phase)
  }
  private arm(ms: number, issue: Problem) {
    this.setup?.()
    this.setup = this.options.clock.after(ms, () => this.fail(issue))
  }

  async start(): Promise<void> {
    check(!this.done && this.phase.kind === 'idle', 'closed')
    this.set({ kind: 'authorizing' })
    if (this.done) return
    this.arm(40000, 'uncertain')
    try {
      const grant = await this.options.authority.issue(this.initial, () => !this.done)
      if (this.done) {
        void this.options.authority.revoke(grant.session_id).catch(() => {})
        return
      }
      this.session = grant.session_id
      check(grant.relay_url === this.options.authority.endpoint, 'unapproved')
      const correlation = uuid(await this.options.id())
      if (this.done) return
      this.correlation = correlation
      this.grantedAt = this.options.clock.now()
      const ttl = Date.parse(grant.expires_at) - this.grantedAt
      check(ttl > 0, 'expired')
      this.authorization = grant
      this.arm(Math.min(10000, ttl), 'expired')
      this.set({ kind: 'connecting' })
      if (this.done) return
      const socket = this.options.open(grant.relay_url)
      this.channel = socket
      socket.listen({
        open: () => this.event(() => this.opened()),
        message: (frame) => this.event(() => this.frame(frame)),
        lost: () => {
          if (!this.done && !this.remoteExit) this.fail('interrupted')
        },
      })
    } catch (error) {
      this.fail(problem(error))
    }
  }

  private event(run: () => void) {
    if (this.done || this.remoteExit) return
    try {
      run()
    } catch (error) {
      this.fail(problem(error))
    }
  }
  private opened() {
    const grant = this.authorization
    check(grant && this.phase.kind === 'connecting' && this.correlation)
    const now = this.options.clock.now()
    check(now >= this.grantedAt, 'clock')
    check(Date.parse(grant.expires_at) > now, 'expired')
    this.authorization = undefined
    this.arm(25000, 'interrupted')
    this.set({ kind: 'attaching' })
    if (this.done) return
    const frame = encodeClient({
      v: 1,
      type: 'session.attach',
      request_id: this.correlation,
      payload: { session_id: grant.session_id, ticket: grant.ticket },
    })
    this.pending.push({ frame, bytes: 0 })
    this.flush()
  }

  private frame(frame: Frame) {
    if (typeof frame !== 'string') {
      check(this.phase.kind === 'active' && frame instanceof Uint8Array && frame.length <= FRAME)
      if (!frame.length) return
      check(
        this.outstanding + frame.length <= WINDOW && this.output.length < MAX_ENTRIES,
        'overloaded',
      )
      this.outstanding += frame.length
      this.output.push(frame.slice())
      this.render()
      return
    }
    const data = relay(frame)
    switch (data.type) {
      case 'session.ready': {
        const p = data.payload
        check(
          this.phase.kind === 'attaching' &&
            this.correlation === data.request_id &&
            p.session_id === this.session,
        )
        check(
          p.cols === this.initial.cols &&
            p.rows === this.initial.rows &&
            p.output_window_bytes === WINDOW,
        )
        this.setup?.()
        this.setup = undefined
        this.correlation = undefined
        this.set({ kind: 'active' })
        return
      }
      case 'session.closed': {
        check(this.phase.kind === 'active' || this.phase.kind === 'attaching')
        const { reason, exit_code } = data.payload
        const end: Extract<Phase, { kind: 'closed' }> = {
          kind: 'closed',
          reason,
          ...(exit_code === undefined ? {} : { exitCode: exit_code }),
        }
        if (reason === 'exit' && (this.rendering || this.output.length)) {
          // A real remote exit preserves the already-received tail only.
          // Revocation, navigation and transport loss discard it immediately.
          this.remoteExit = end
          this.pending = []
          this.inputBytes = 0
          this.inputTimer?.()
          this.inputTimer = undefined
          this.writing?.()
          this.writing = undefined
          this.ackTimer?.()
          this.ackTimer = undefined
          this.set({ kind: 'closing' })
        } else this.finish(end, false)
        return
      }
      case 'error':
        if (data.request_id !== undefined)
          check(this.phase.kind === 'attaching' && data.request_id === this.correlation)
        if (data.payload.fatal || this.phase.kind !== 'active') this.fail(data.payload.code)
        return
    }
  }

  // A single presenter preserves byte order. Its completion callback means
  // the screen update was consumed, not merely appended to a native queue.
  private render() {
    if (this.done || this.rendering) return
    const bytes = this.output.shift()
    if (!bytes) {
      if (this.remoteExit) this.finish(this.remoteExit, false)
      return
    }
    this.rendering = this.options.clock.after(STALL, () => this.fail('overloaded'))
    this.options
      .present(bytes)
      .then(() => {
        if (this.done) return
        this.rendering?.()
        this.rendering = undefined
        if (!this.remoteExit) {
          this.consumed = advance(this.consumed, bytes.length)
          this.credit += bytes.length
          if (this.credit >= INPUT) this.ack()
          else this.ackTimer ??= this.options.clock.after(100, () => this.ack())
        }
        this.render()
      })
      .catch((error) => this.fail(problem(error)))
  }
  private ack() {
    if (this.done || this.remoteExit) return
    this.ackTimer?.()
    this.ackTimer = undefined
    if (this.credit > 0) {
      this.acknowledge = true
      this.flush()
    }
  }

  // Preserve input and resize ordering. A cumulative acknowledgment can pass
  // pending input, but can never acknowledge a future display update.
  private flush() {
    const socket = this.channel
    if (!socket || this.writing || this.done || this.remoteExit) return
    let item: Send | undefined
    if (this.acknowledge && this.credit) {
      this.acknowledge = false
      this.ackTimer?.()
      this.ackTimer = undefined
      item = {
        frame: encodeClient({
          v: 1,
          type: 'terminal.ack',
          payload: { consumed_bytes: this.consumed },
        }),
        bytes: 0,
      }
      // The peer can receive a receipt and send more data before the native
      // write callback returns. Grant credit once when dispatching, never
      // while a prior write still blocks this receipt. A failed send closes
      // the connection without retrying or reusing this accounting.
      this.outstanding -= this.credit
      this.credit = 0
    } else item = this.pending.shift()
    if (!item) return
    const { frame, bytes } = item
    this.writing = this.options.clock.after(STALL, () => this.fail('interrupted'))
    try {
      socket
        .send(frame)
        .then(() => {
          if (this.done || this.remoteExit) return
          this.writing?.()
          this.writing = undefined
          this.inputBytes -= bytes
          if (bytes) this.holdInput(bytes)
          this.flush()
        })
        .catch(() => {
          if (!this.remoteExit) this.fail('interrupted')
        })
    } catch {
      this.fail('interrupted')
    }
  }

  // Native completion does not confirm an SSH write. V1 acknowledges only
  // output. Retain counts for one full interval, using a single timer and
  // leaving later completions for the next interval. Never retain the text.
  private holdInput(bytes: number) {
    this.recentInput += bytes
    if (this.inputTimer) return
    const batch = this.recentInput
    this.inputTimer = this.options.clock.after(INPUT_HOLD_MS, () => {
      this.inputTimer = undefined
      if (this.done || this.remoteExit) return
      this.recentInput -= batch
      if (this.recentInput) this.holdInput(0)
    })
  }
  input(text: string) {
    check(this.phase.kind === 'active' && !this.done, 'closed')
    const frames = chunks(text)
    const added = frames.reduce((n, part) => n + part.length, 0)
    check(
      this.inputBytes + this.recentInput + added <= INPUT &&
        this.pending.length + frames.length <= MAX_ENTRIES,
      'overloaded',
    )
    this.inputBytes += added
    for (const frame of frames) this.pending.push({ frame, bytes: frame.length })
    this.flush()
  }
  resize(dimensions: Size) {
    check(this.phase.kind === 'active' && !this.done, 'closed')
    const frame = encodeClient({ v: 1, type: 'terminal.resize', payload: size(dimensions) })
    if (this.pending[this.pending.length - 1]?.resize) this.pending.pop()
    check(this.pending.length < MAX_ENTRIES, 'overloaded')
    this.pending.push({ frame, bytes: 0, resize: true })
    this.flush()
  }

  close() {
    if (this.done) return
    if (
      this.channel &&
      !this.writing &&
      (this.phase.kind === 'attaching' || this.phase.kind === 'active')
    ) {
      const frame = encodeClient({ v: 1, type: 'session.close', payload: { reason: 'user' } })
      try {
        void this.channel.send(frame).catch(() => {})
      } catch {
        /* Revoke through Server too. */
      }
    }
    this.finish({ kind: 'closed', reason: 'user' }, !this.remoteExit)
  }
  private fail(issue: Problem | RelayCode) {
    this.finish({ kind: 'failed', issue }, true)
  }
  private finish(phase: Phase, revoke: boolean) {
    if (this.done) return
    this.done = true
    this.setup?.()
    this.ackTimer?.()
    this.writing?.()
    this.rendering?.()
    this.inputTimer?.()
    this.inputTimer = undefined
    this.setup = undefined
    this.ackTimer = undefined
    this.writing = undefined
    this.rendering = undefined
    this.pending = []
    this.output = []
    this.authorization = undefined
    this.correlation = undefined
    const socket = this.channel
    this.channel = undefined
    try {
      socket?.close()
    } catch {
      /* Continue local cleanup. */
    }
    const id = this.session
    this.session = undefined
    if (revoke && id) void this.options.authority.revoke(id).catch(() => {})
    this.set(phase)
  }
}
