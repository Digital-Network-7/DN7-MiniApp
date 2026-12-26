import { sessionInfo, type SessionInfo } from './assets'
import { length } from './binary'
import { check, Fault } from './fault'
import { integer, parse, shape, text, uuid } from './json'
import type { Http, Response } from './server'

const suffix = '@dn7.cn'
const reserved = new Set([
  'admin',
  'postmaster',
  'abuse',
  'support',
  'security',
  'noreply',
  'root',
  'dn7',
  'mailer-daemon',
])
export function username(input: unknown) {
  const name = text(input, 32, 3)
  check(
    /^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$/.test(name) && !name.includes('..') && !reserved.has(name),
  )
  return name
}
export function candidate(value: unknown) {
  const input = text(value, 32, 3).trim()
  check(/^[A-Za-z0-9._-]+$/.test(input))
  return username(input.toLowerCase())
}
export function password(value: unknown) {
  const secret = text(value, 128)
  check(length(secret) >= 12 && length(secret) <= 128)
  return secret
}
export function address(name: string) {
  return username(name) + suffix
}
export function profileValue(input: unknown) {
  const data = shape(input, [
    'name',
    'revision',
    'year',
    'observed_at',
    'next_reset_at',
    'remaining',
    'protected',
    'suggest_name',
  ])
  const name = username(data.name),
    revision = integer(data.revision, 1)
  const year = integer(data.year, 1970, 9999),
    observed = integer(data.observed_at),
    reset = integer(data.next_reset_at)
  const remaining = integer(data.remaining, 0, 1)
  check(
    reset === Date.UTC(year + 1, 0, 1) / 1000 - 28800 &&
      observed >= Date.UTC(year, 0, 1) / 1000 - 28800 &&
      observed < reset,
  )
  check(
    typeof data.suggest_name === 'boolean' &&
      (!data.suggest_name || (revision === 1 && /^wx[a-z0-9]{8}$/.test(name))),
  )
  let prior: { name: string; until: number; restore: boolean } | null = null
  if (data.protected !== null) {
    const p = shape(data.protected, ['name', 'expires_at', 'can_restore'])
    const old = username(p.name)
    check(old !== name && typeof p.can_restore === 'boolean')
    prior = {
      name: old,
      until: integer(p.expires_at, observed + 1, observed + 30 * 86400),
      restore: p.can_restore,
    }
  }
  return { name, revision, year, remaining, observed, reset, prior }
}
export type Profile = ReturnType<typeof profileValue>
export type Change =
  { action: 'rename'; name: string; release?: string } | { action: 'restore'; name: string }
export function updateBody(previous: Profile, change: Change, current_password: string) {
  const name = username(change.name)
  check(previous.name !== name)
  if (change.action === 'restore') {
    check(previous.prior?.name === name && previous.prior.restore)
    return JSON.stringify({
      current_password: password(current_password),
      change: { action: 'restore', name },
    })
  }
  check(
    change.action === 'rename' &&
      previous.remaining === 1 &&
      name !== previous.prior?.name &&
      change.release === previous.prior?.name,
  )
  return JSON.stringify({
    current_password: password(current_password),
    change: { action: 'rename', name, release: change.release },
  })
}
export function confirmUpdate(previous: Profile, change: Change, value: unknown) {
  const next = profileValue(value)
  check(
    next.revision === previous.revision + 1 &&
      next.name === change.name &&
      next.remaining === 0 &&
      next.prior?.name === previous.name &&
      next.prior.restore === (change.action === 'rename'),
    'uncertain',
  )
  return next
}
export function readProfile(reply: Response) {
  check(reply.status === 200 && reply.cacheControl === 'no-store', 'unavailable')
  return profileValue(parse(reply.body, 4096))
}
export function errorCode(reply: Response) {
  try {
    if (reply.cacheControl !== 'no-store') return ''
    return text(shape(shape(parse(reply.body, 1024), ['error']).error, ['code']).code, 48)
  } catch {
    return ''
  }
}
export interface NameControl {
  load(): Promise<Profile>
  change(prior: Profile, change: Change, secret: string): Promise<Profile>
}

// The platform code comes from an explicitly supplied, trusted integration.
// Never solicit a platform identifier, a bearer token or a code from the view.
export type Assertion = () => Promise<string>
export class Enrollment {
  private closed = false
  private challenge = ''
  private grant = ''
  private account = ''
  constructor(
    private readonly http: Http,
    private readonly prove: Assertion,
  ) {}
  close() {
    this.closed = true
    this.challenge = ''
    this.grant = ''
    this.account = ''
  }
  private active() {
    check(!this.closed, 'closed')
  }
  private async once() {
    this.active()
    const code = text(await this.prove(), 256)
    this.active()
    check(/^[!-~]+$/.test(code))
    return code
  }
  private async call(route: string, expect: number, body?: object, unbound = false) {
    this.active()
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (body) headers['Content-Type'] = 'application/json'
    let result: Response
    try {
      result = await this.http({
        path: '/api/v1/auth/' + route,
        method: body ? 'POST' : 'GET',
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new Fault(body ? 'uncertain' : 'unavailable')
    }
    this.active()
    if (unbound && result.status === 404 && errorCode(result) === 'not_found') return null
    if (result.status === 429) throw new Fault('overloaded')
    if (result.status === 409) throw new Fault('conflict')
    if (result.status === 400) throw new Fault('invalid')
    check(
      result.status === expect && result.cacheControl === 'no-store',
      body ? 'uncertain' : 'unavailable',
    )
    const value = parse(result.body, 4096)
    // Only the explicit no-store 404 above is an unbound assertion.
    check(value !== null && typeof value === 'object' && !Array.isArray(value))
    return value
  }
  private async enabled() {
    const config = shape(await this.call('registration', 200), ['mode'])
    check(config.mode === 'verified', 'unapproved')
  }
  async signIn(): Promise<SessionInfo | null> {
    await this.enabled()
    const result = await this.call('mini/login', 200, { platform_code: await this.once() }, true)
    if (result === null) return null
    const session = sessionInfo(result)
    const current = sessionInfo(await this.call('me', 200))
    check(session.account.id === current.account.id && session.csrf === current.csrf, 'wrong-session')
    return session
  }
  async start(value: string) {
    const auxiliary_email = text(value, 254).trim()
    check(
      /^[\x21-\x3f\x41-\x7e]+@[\da-z-]+(?:\.[\da-z-]+)+$/i.test(auxiliary_email) &&
        !/(?:@|\.)dn7\.cn$/i.test(auxiliary_email),
    )
    this.challenge = ''
    this.grant = ''
    this.account = ''
    await this.enabled()
    const reply = shape(
      await this.call('signup/start', 202, {
        source: 'mini',
        auxiliary_email,
        platform_code: await this.once(),
      }),
      ['challenge_id', 'email', 'expires_at'],
    )
    integer(reply.expires_at, 1)
    const email = text(reply.email, 17, 17)
    check(/^wx[a-z0-9]{8}@dn7\.cn$/.test(email))
    this.challenge = uuid(reply.challenge_id)
    this.account = email
    return email
  }
  async verify(value: string) {
    check(this.challenge !== '' && !this.grant && /^\d{6}$/.test(value))
    const result = shape(
      await this.call('signup/verify', 200, { challenge_id: this.challenge, code: value }),
      ['grant'],
    )
    const grant = text(result.grant, 43, 43)
    check(/^[A-Za-z0-9_-]{43}$/.test(grant))
    this.grant = grant
  }
  async create(secret: string) {
    check(this.challenge !== '' && this.grant !== '')
    const credential = password(secret)
    const grant = this.grant
    this.grant = ''
    const result = shape(
      await this.call('signup/finish', 201, {
        challenge_id: this.challenge,
        grant,
        password: credential,
      }),
      ['email'],
    )
    check(result.email === this.account, 'uncertain')
    this.challenge = ''
    return this.account
  }
}
