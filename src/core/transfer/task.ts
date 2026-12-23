import { count } from '../binary'
import { check, problem, type Problem } from '../fault'
import type { Clock } from '../terminal'
import type { Intent } from './control'
import {
  Lifetime,
  Upload,
  inspect,
  readJSON,
  request,
  stream,
  type Exchange,
  type Reader,
  type Response,
  type Stage,
  type Stop,
} from './data'
import { atMost, correlate, listing, status, stopped, type Entry, type Status } from './wire'

export type Selection =
  | { operation: 'list' }
  | { operation: 'upload'; source: Reader }
  | { operation: 'download'; bytes: string; open: (bytes: string, stop: Stop) => Promise<Stage> }

export type Phase =
  | 'idle'
  | 'authorizing'
  | 'streaming'
  | 'committing'
  | 'checking'
  | 'cancelling'
  | 'saving'
  | 'review'
  | 'uncertain'
  | 'local-review'
  | 'conflict'
  | 'cancelled'
  | 'failed'
  | 'succeeded'

export interface Snapshot {
  readonly phase: Phase
  readonly id: string | undefined
  readonly bytes: string
  readonly cleanupPending: boolean
  readonly localCleanupPending: boolean
  readonly issue: Problem | undefined
}

const idleMs = 30_000
const pollMs = 1500
// Claim the intent before any asynchronous grant work. A second wrapper
// must not interpret the first one's active task as its own recovery target.
const reserved = new WeakSet<Intent>()

// A single operation owns the account intent, one transport, input reader or
// private output stage, timers and cancellation. No retry opens a second body.
export class Task {
  private readonly stop: Lifetime
  private phase: Phase = 'idle'
  private bytes = '0'
  private issue: Problem | undefined
  private localCleanup = false
  private idle: (() => void) | undefined
  private poll: (() => void) | undefined
  private monitoring = false
  private upload: Upload | undefined
  private sent = false
  private sourceComplete = false
  private cancelled = false
  private outcome: Status | undefined
  private selection: Selection | undefined
  private entries: readonly Entry[] | undefined

  constructor(
    private readonly intent: Intent,
    selection: Selection,
    private readonly exchange: Exchange,
    private readonly clock: Clock,
    private readonly update: (value: Snapshot) => void = () => {},
  ) {
    const request = intent.request
    check(selection.operation === request.operation)
    if (selection.operation === 'download') {
      check(atMost(count(selection.bytes), intent.target.max_bytes), 'denied')
    }
    check(!reserved.has(intent), 'closed')
    reserved.add(intent)
    this.stop = new Lifetime(intent.current)
    this.selection = { ...selection }
  }

  state(): Snapshot {
    return {
      phase: this.phase,
      id: this.intent.id(),
      bytes: this.bytes,
      cleanupPending: this.intent.record()?.cleanup_pending ?? false,
      localCleanupPending: this.localCleanup,
      issue: this.issue,
    }
  }

  directory() {
    this.intent.current()
    check(this.entries && this.phase === 'succeeded', 'closed')
    return this.entries
  }

  private set(phase: Phase, issue?: Problem) {
    this.phase = phase
    this.issue = issue
    // A detached renderer may fail. It cannot authorize an operation, change
    // an outcome or bypass the staging and transport cleanup paths.
    try {
      this.update(this.state())
    } catch {
      /* keep the task owner responsible */
    }
  }
  private progress() {
    this.idle?.()
    this.idle = this.clock.after(idleMs, () => this.stop.close())
  }
  private monitor() {
    this.monitoring = true
    const next = () => {
      this.poll = this.clock.after(pollMs, () => void tick())
    }
    const tick = async () => {
      try {
        const state = await this.intent.verify()
        if (!this.monitoring) return
        if (state.confirmed_bytes !== this.bytes) this.progress()
        this.bytes = state.confirmed_bytes
        if (stopped(state)) {
          this.outcome = state
          this.stop.close()
          return
        }
        this.set(state.phase === 'committing' ? 'committing' : 'streaming')
      } catch {
        /* A lost read cannot prove a failed commit. */
      }
      if (this.monitoring && !this.stop.aborted) next()
    }
    next()
  }
  private stopMonitoring() {
    this.monitoring = false
    this.poll?.()
    this.poll = undefined
  }
  private close() {
    this.stopMonitoring()
    this.idle?.()
    this.idle = undefined
    this.stop.close()
  }

  cancel() {
    if (
      this.cancelled ||
      !['idle', 'authorizing', 'streaming', 'committing', 'checking', 'review'].includes(this.phase)
    )
      return
    if (
      this.intent.record()?.phase === 'uncertain' ||
      (this.phase === 'checking' && this.stop.aborted) ||
      (this.phase === 'review' && this.sent && this.intent.request.operation === 'upload')
    )
      return
    this.cancelled = true
    this.close()
    if (this.phase === 'idle') {
      const input = this.selection
      this.selection = undefined
      if (input?.operation === 'upload') this.release(input.source)
      this.set('cancelled')
      return
    }
    // Do not serialize revocation behind a blocked local write. The intent
    // coalesces DELETE and never sends it again after losing the response.
    if (this.intent.id()) void this.intent.cancel().catch(() => {})
    if (this.phase === 'review') void this.reconcile(true)
    else this.set('cancelling')
  }

  private outcomeOf(record: Status) {
    if (this.intent.request.operation === 'upload') this.bytes = record.confirmed_bytes
    switch (record.phase) {
      case 'succeeded':
        // Server can prove an upload committed after the PUT was interrupted.
        // It cannot prove a usable local file or a complete directory response.
        if (this.sent && (this.upload?.complete || this.sourceComplete)) this.set('succeeded')
        else this.set('failed', this.issue ?? 'interrupted')
        break
      case 'failed':
        this.set('failed', this.issue ?? 'interrupted')
        break
      case 'cancelled':
        this.set(this.cancelled ? 'cancelled' : 'failed', this.issue)
        break
      case 'uncertain':
        this.set('uncertain', 'uncertain')
        break
      default:
        this.set('review', 'uncertain')
    }
  }
  private lostLogin() {
    const phase =
      this.intent.record()?.phase === 'uncertain'
        ? 'uncertain'
        : this.sent && this.intent.request.operation === 'upload'
          ? 'review'
          : 'failed'
    this.set(phase, 'wrong-session')
  }
  private async reconcile(cancel: boolean) {
    this.set(cancel ? 'cancelling' : 'checking', this.issue)
    try {
      const record = await (cancel ? this.intent.cancel() : this.intent.verify())
      this.outcomeOf(record)
    } catch (error) {
      if (problem(error) === 'wrong-session') this.lostLogin()
      else this.set(this.intent.record()?.phase === 'uncertain' ? 'uncertain' : 'review', 'uncertain')
    }
  }

  async verify() {
    if (this.phase === 'review' || this.phase === 'uncertain') await this.reconcile(false)
    return this.state()
  }

  private async confirmed(expected: string) {
    for (let i = 0; i < 5; i++) {
      this.stop.check()
      const record = await this.intent.verify()
      this.stop.check()
      if (record.phase === 'succeeded') {
        check(record.confirmed_bytes === expected)
        return
      }
      check(record.phase === 'streaming')
      if (i < 4)
        await new Promise<void>((resolve) => {
          const cancel = this.clock.after((i + 1) * 200, () => {
            remove()
            resolve()
          })
          const remove = this.stop.listen(() => {
            cancel()
            resolve()
          })
        })
    }
    check(false, 'uncertain')
  }

  private release(reader: Reader) {
    try {
      reader.close()
    } catch {
      this.localCleanup = true
    }
  }

  async run() {
    if (this.phase === 'cancelled') return this.state()
    const selected = this.selection
    check(selected && this.phase === 'idle', 'closed')
    this.selection = undefined
    let detach: (() => void) | undefined
    let response: Response | undefined
    let stage: Stage | undefined
    let requested = false
    let publishing = false
    const moved = () => this.progress()
    try {
      detach = this.intent.watch(() => this.close())
      this.set('authorizing')
      this.stop.check()
      requested = true
      await this.intent.issue()
      this.stop.check()
      this.progress()
      if (selected.operation === 'upload') {
        const plan = this.intent.request
        check(plan.operation === 'upload')
        this.upload = new Upload(selected.source, plan.upload_bytes, this.stop, moved)
        await this.upload.prepare()
      }
      this.stop.check()
      this.set('streaming')
      this.stop.check()
      const grant = this.intent.consume(this.clock.now())
      const payload = request(grant, this.upload)
      if (this.upload) this.monitor()
      this.sent = true
      response = await this.exchange(payload, this.stop)
      this.stopMonitoring()
      this.stop.check()
      this.progress()
      const size = inspect(response, grant)
      if (selected.operation === 'download') {
        check(size === selected.bytes)
        stage = await selected.open(size, this.stop)
        this.stop.check()
        const sink = stage
        await stream(
          response,
          size,
          this.stop,
          (part) => sink.write(part, this.stop),
          (n) => {
            this.progress()
            this.bytes = n
            this.set('streaming')
          },
        )
        this.set('checking')
        await this.confirmed(size)
        this.stop.check()
        this.set('saving')
        this.stop.check()
        publishing = true
        const published = await stage.publish()
        if (published === 'exists') this.set('conflict')
        else {
          check(published === 'created')
          stage = undefined
          this.set('succeeded')
        }
      } else {
        const raw = await readJSON(response, size, this.stop, moved)
        this.stop.check()
        if (selected.operation === 'list') {
          const data = listing(raw)
          check(data.transfer_id === grant.transfer_id)
          this.set('checking')
          await this.confirmed('0')
          this.stop.check()
          this.entries = data.entries
          this.set('succeeded')
        } else {
          check(this.upload?.complete)
          const receipt = correlate(
            status(raw),
            this.intent.request,
            grant.transfer_id,
            this.intent.target.max_bytes,
            this.intent.record(),
          )
          this.set('checking')
          const actual = await this.intent.verify()
          this.stop.check()
          correlate(
            actual,
            this.intent.request,
            grant.transfer_id,
            this.intent.target.max_bytes,
            receipt,
          )
          this.outcomeOf(actual)
        }
      }
    } catch (error) {
      this.close()
      const issue = problem(error)
      this.issue = issue
      if (publishing) this.set('local-review', 'uncertain')
      else if (issue === 'wrong-session') this.lostLogin()
      else if (!requested || issue === 'closed' || (!this.intent.id() && issue === 'denied'))
        this.set(this.cancelled ? 'cancelled' : 'failed', issue)
      else if (this.outcome) this.outcomeOf(this.outcome)
      else await this.reconcile(this.cancelled || !this.sent)
    } finally {
      this.close()
      detach?.()
      if (response) this.release(response)
      if (selected.operation === 'upload') {
        this.sourceComplete = this.upload?.complete ?? false
        this.upload = undefined
        this.release(selected.source)
      }
      // discard is scoped only to the private staging object. A published or
      // pre-existing destination is never removed, even after an ambiguous save.
      if (stage)
        try {
          await stage.discard()
        } catch {
          this.localCleanup = true
        }
      if (this.localCleanup) this.set(this.phase, this.issue)
    }
    return this.state()
  }
}
