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

type Stage =
  'welcome' | 'loading' | 'enroll' | 'code' | 'password' | 'created' | 'profile' | 'review' | 'stale'
export interface AccountView {
  token: string
  stage: Stage
  busy: boolean
  feedback: string
  account: string
  prior: string
  until: string
  reset: string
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
    case 'uncertain':
      return '结果待确认，请重新核对账户。不会自动重复提交。'
    case 'denied':
      return '当前密码不正确，请重新输入。'
    case 'unapproved':
      return '当前环境未开放验证注册。'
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
// Secrets are accepted only from a single native form event. The rendered
// state never receives the original input, platform proof, grant or CSRF.
export class AccountPanel {
  private token = ''
  private stage: Stage = 'loading'
  private closed = false
  private busy = false
  private profile: Profile | undefined
  private change: Change | undefined
  private account = ''
  constructor(
    private readonly api: NameControl | Enrollment,
    private readonly hooks: Callbacks,
  ) {}
  close() {
    this.closed = true
    if (this.api instanceof Enrollment) this.api.close()
    this.change = undefined
    this.profile = undefined
    this.account = ''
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
      account: record ? address(record.name) : this.account,
      prior: record?.prior ? address(record.prior.name) : '',
      until: record?.prior ? beijing(record.prior.until) : '',
      reset: record ? beijing(record.reset) : '',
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
          case 'signin': {
            check(entry === 'welcome' || entry === 'created')
            const session = await this.api.signIn()
            if (this.closed) return
            if (session) {
              this.close()
              await this.hooks.exit()
              return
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
        if (
          problem(e) === 'uncertain' ||
          problem(e) === 'conflict' ||
          (action === 'create' && problem(e) !== 'invalid')
        )
          this.stage = 'welcome'
      } else if (
        action === 'read' ||
        (action === 'confirm' && !['denied', 'invalid', 'overloaded'].includes(problem(e)))
      ) {
        this.profile = undefined
        this.change = undefined
        this.stage = 'stale'
      }
      note = feedback(e)
    } finally {
      this.busy = false
      this.draw(note)
    }
  }
}
