import {
  address,
  candidate,
  Enrollment,
  password,
  type Change,
  type NameControl,
  type Profile,
} from '../core/account'
import { check, problem } from '../core/fault'
import { text } from '../core/json'
import type { Clock } from '../core/terminal'

type Stage =
  | 'welcome'
  | 'loading'
  | 'enroll'
  | 'code'
  | 'password'
  | 'created'
  | 'linkCode'
  | 'linkReview'
  | 'linkApproved'
  | 'profile'
  | 'review'
  | 'stale'
export interface AccountView {
  token: string
  stage: Stage
  busy: boolean
  feedback: string
  account: string
  approval: string
  prior: string
  until: string
  reset: string
  year: number
  remaining: number
  canRestore: boolean
  target: string
  release: string
  restore: boolean
}
interface Callbacks {
  nonce: () => string
  draw: (view: AccountView) => void
  exit: () => Promise<void>
  expired: () => void
}

function beijing(at: number) {
  return new Date((at + 28800) * 1000).toISOString().slice(0, 16).replace('T', ' ')
}
function feedback(e: unknown) {
  switch (problem(e)) {
    case 'expired':
      return '绑定已过期，请在网页重新发起。'
    case 'uncertain':
      return '结果待确认，请重新核对账户。不会自动重复提交。'
    case 'denied':
      return '当前密码不正确，请重新输入。'
    case 'unapproved':
      return '当前环境未开放验证注册。'
    case 'name-year':
      return '北京时间已跨年，本次未改名。请刷新并重新核对年度次数。'
    case 'conflict':
      return '名称或绑定状态已变化，请刷新核对。已有账号请直接登录。'
    case 'overloaded':
      return '操作过于频繁，请稍后再试。'
    case 'invalid':
      return '请检查输入内容、验证码和有效期。'
    default:
      return '服务暂时不可用，请稍后再试。'
  }
}
// Never render a submitted secret, platform assertion, proof, grant or CSRF.
// Only the code meant to be read back to the browser is briefly visible.
export class AccountPanel {
  private token = ''
  private stage: Stage = 'loading'
  private closed = false
  private busy = false
  private profile: Profile | undefined
  private change: Change | undefined
  private account = ''
  private approval = ''
  private timer: (() => void) | undefined
  constructor(
    private readonly api: NameControl | Enrollment,
    private readonly clock: Clock,
    private readonly hooks: Callbacks,
  ) {}
  close() {
    this.closed = true
    this.forget()
    if (this.api instanceof Enrollment) this.api.close()
    this.change = undefined
    this.profile = undefined
    this.account = ''
  }
  private forget() {
    this.timer?.()
    this.timer = undefined
    this.approval = ''
    this.account = ''
    this.stage = 'welcome'
  }
  private expireIn(ms: number) {
    this.timer?.()
    this.timer = this.clock.after(ms, () => {
      this.forget()
      if (this.api instanceof Enrollment) void this.api.cancelLink().catch(() => {})
      this.draw('绑定已过期，请在网页重新发起。')
    })
  }
  private draw(note = '') {
    if (this.closed) return
    const record = this.profile
    this.token = this.hooks.nonce()
    this.hooks.draw({
      token: this.token,
      stage: this.stage,
      busy: this.busy,
      feedback: note,
      approval: this.stage === 'linkApproved' && !this.busy ? this.approval : '',
      account: record ? address(record.name) : this.account,
      prior: record?.prior ? address(record.prior.name) : '',
      until: record?.prior ? beijing(record.prior.until) : '',
      reset: record ? beijing(record.reset) : '',
      year: record?.year ?? 0,
      remaining: record?.remaining ?? 0,
      canRestore: record?.prior?.restore ?? false,
      target: this.change ? address(this.change.name) : '',
      release:
        this.change?.action === 'rename' && this.change.release ? address(this.change.release) : '',
      restore: this.change?.action === 'restore',
    })
  }
  async open() {
    if (this.api instanceof Enrollment) {
      this.stage = 'welcome'
      this.draw()
      return
    }
    await this.act('', 'read')
  }
  async act(token: string, action: string, fields: Record<string, unknown> = {}) {
    if (this.busy || this.closed || token !== this.token) return
    const entry = this.stage
    if (action === 'exit') {
      this.close()
      await this.hooks.exit()
      return
    }
    this.busy = true
    this.draw()
    let note = ''
    try {
      if (this.api instanceof Enrollment) {
        switch (action) {
          case 'link':
            check(entry === 'welcome' || entry === 'enroll')
            this.forget()
            this.stage = 'linkCode'
            break
          case 'previewLink': {
            check(entry === 'linkCode')
            const view = await this.api.previewLink(text(fields.code, 8, 8))
            if (this.closed) return
            this.account = view.account
            this.stage = 'linkReview'
            this.expireIn(view.left)
            break
          }
          case 'approveLink': {
            check(entry === 'linkReview')
            if (
              !Array.isArray(fields.review) ||
              fields.review.length !== 1 ||
              fields.review[0] !== this.account
            ) {
              note = '请先确认这是你自己的账号。'
              break
            }
            const view = await this.api.approveLink(this.account)
            if (this.closed) return
            this.approval = view.approval
            this.stage = 'linkApproved'
            this.expireIn(view.left)
            break
          }
          case 'cancelLink':
            check(entry === 'linkCode' || entry === 'linkReview' || entry === 'linkApproved')
            this.forget()
            await this.api.cancelLink()
            break
          case 'linkedLogin':
          case 'signin': {
            check(
              action === 'linkedLogin'
                ? entry === 'linkApproved'
                : entry === 'welcome' || entry === 'created',
            )
            const session = await this.api.signIn()
            if (this.closed) return
            if (session) {
              this.close()
              await this.hooks.exit()
              return
            }
            if (action === 'linkedLogin') {
              note = '请先在原网页完成确认，再重新登录。'
              break
            }
            this.stage = 'enroll'
            break
          }
          case 'again':
            check(entry === 'password' || entry === 'code')
            this.stage = 'enroll'
            this.account = ''
            break
          case 'send': {
            check(entry === 'enroll')
            this.account = await this.api.start(text(fields.email, 254).trim())
            this.stage = 'code'
            break
          }
          case 'verify':
            check(entry === 'code')
            await this.api.verify(text(fields.code, 6, 6))
            this.stage = 'password'
            break
          case 'create': {
            check(entry === 'password')
            const secret = password(fields.password)
            check(secret === fields.confirm)
            this.account = await this.api.create(secret)
            this.stage = 'created'
            break
          }
          default:
            check(false)
        }
      } else if (action === 'read') {
        this.profile = undefined
        this.change = undefined
        this.profile = await this.api.load()
        this.stage = 'profile'
      } else {
        const previous = this.profile
        check(previous)
        switch (action) {
          case 'rename': {
            check(entry === 'profile' && previous.remaining === 1)
            const name = candidate(fields.name)
            check(name !== previous.name && name !== previous.prior?.name)
            this.change = {
              action: 'rename',
              name,
              ...(previous.prior ? { release: previous.prior.name } : {}),
            }
            this.stage = 'review'
            break
          }
          case 'restore':
            check(entry === 'profile' && previous.prior?.restore)
            this.change = { action: 'restore', name: previous.prior.name }
            this.stage = 'review'
            break
          case 'cancel':
            this.change = undefined
            this.stage = 'profile'
            break
          case 'confirm': {
            check(entry === 'review' && this.change)
            if (this.change.action === 'rename' && this.change.release) {
              const release = fields.release
              check(
                Array.isArray(release) &&
                  release.length === 1 &&
                  release[0] === address(this.change.release),
              )
            }
            const updated = await this.api.change(previous, this.change, password(fields.password))
            if (this.closed) return
            this.profile = updated
            this.change = undefined
            this.stage = 'profile'
            note = '用户名已更新。下次登录请使用新的完整地址。'
            break
          }
          default:
            check(false)
        }
      }
    } catch (e) {
      if (this.closed) return
      if (problem(e) === 'wrong-session') {
        this.close()
        this.hooks.expired()
        return
      }
      if (this.api instanceof Enrollment) {
        if (action === 'create' && problem(e) === 'signup-expired') {
          this.forget()
          this.stage = 'enroll'
          note = '注册凭证已失效，请重新验证辅助邮箱。'
          return
        }
        if (
          action === 'approveLink' ||
          action === 'previewLink' ||
          action === 'linkedLogin' ||
          problem(e) === 'uncertain' ||
          problem(e) === 'conflict' ||
          (action === 'create' && problem(e) !== 'invalid')
        ) {
          this.forget()
          void this.api.cancelLink().catch(() => {})
        }
      } else if (
        action === 'read' ||
        (action === 'confirm' && !['denied', 'invalid', 'overloaded'].includes(problem(e)))
      ) {
        this.profile = undefined
        this.change = undefined
        this.stage = 'stale'
      }
      note =
        action === 'create' && problem(e) === 'uncertain'
          ? '注册结果待确认，请先尝试登录核对账户。不会自动重复注册。'
          : feedback(e)
    } finally {
      this.busy = false
      this.draw(note)
    }
  }
}
