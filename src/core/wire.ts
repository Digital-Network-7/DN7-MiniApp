import { count, length, WINDOW } from './binary'
import { check, Fault } from './fault'
import { integer, oneOf, parse, shape, text, uuid } from './json'

export interface Size {
  cols: number
  rows: number
}
export interface Create {
  device_id: string
  identity_id: string
  purpose: 'terminal'
  terminal: Size
}
export interface Grant {
  session_id: string
  relay_url: string
  ticket: string
  expires_at: string
}
export type Policy = (url: string) => boolean

const reasons = ['user', 'revoked', 'exit', 'timeout', 'disconnected', 'error'] as const
export type Reason = (typeof reasons)[number]
const states = ['issued', 'attaching', 'connecting', 'ready', 'closing', 'closed', 'failed'] as const
const codes = [
  'protocol.unsupported_version',
  'protocol.unknown_type',
  'protocol.invalid_state',
  'auth.invalid_grant',
  'relay.unavailable',
  'agent.route_pending',
  'agent.route_changed',
  'agent.offline',
  'ssh.host_key_unknown',
  'ssh.host_key_changed',
  'ssh.authentication_failed',
  'terminal.slow_consumer',
] as const
export type RelayCode = (typeof codes)[number] | 'unknown'

function reason(value: unknown): Reason {
  return oneOf(value, reasons)
}
function ticket(value: unknown): string {
  const token = text(value, 4094)
  check(length(JSON.stringify(token)) <= 4096)
  return token
}
export function size(value: unknown): Size {
  const v = shape(value, ['cols', 'rows'])
  return { cols: integer(v.cols, 1, 1000), rows: integer(v.rows, 1, 500) }
}
export function request(raw: string): Create {
  const value = shape(parse(raw), ['device_id', 'identity_id', 'purpose', 'terminal'])
  check(value.purpose === 'terminal')
  return {
    device_id: uuid(value.device_id),
    identity_id: uuid(value.identity_id),
    purpose: 'terminal',
    terminal: size(value.terminal),
  }
}
export function issued(raw: string, permits: Policy, unapproved?: (session: string) => void): Grant {
  const v = shape(parse(raw), ['session_id', 'relay_url', 'ticket', 'expires_at'])
  const expires = text(v.expires_at, 24, 24)
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expires))
  const date = new Date(expires)
  check(Number.isFinite(date.getTime()) && date.toISOString() === expires)
  const url = text(v.relay_url, 320)
  const grant = {
    session_id: uuid(v.session_id),
    relay_url: url,
    ticket: ticket(v.ticket),
    expires_at: expires,
  }
  if (!permits(url)) {
    unapproved?.(grant.session_id)
    throw new Fault('unapproved')
  }
  return grant
}
export function status(raw: string) {
  const v = shape(parse(raw), ['session_id', 'state', 'generation'])
  return {
    session_id: uuid(v.session_id),
    state: oneOf(v.state, states),
    generation: count(v.generation),
  }
}

export type ClientFrame =
  | {
      v: 1
      type: 'session.attach'
      request_id: string
      payload: { session_id: string; ticket: string }
    }
  | { v: 1; type: 'terminal.resize'; payload: Size }
  | { v: 1; type: 'terminal.ack'; payload: { consumed_bytes: string } }
  | { v: 1; type: 'session.close'; payload: { reason: Reason } }

export type RelayFrame =
  | {
      v: 1
      type: 'session.ready'
      request_id: string
      payload: Size & { session_id: string; output_window_bytes: number }
    }
  | { v: 1; type: 'session.closed'; payload: { reason: Reason; exit_code?: number } }
  | {
      v: 1
      type: 'error'
      request_id?: string
      payload: { code: RelayCode; fatal: boolean; retryable: boolean }
    }

function envelope(raw: string) {
  const v = shape(parse(raw), ['v', 'type', 'payload'], ['request_id'])
  check(v.v === 1)
  return {
    type: text(v.type, 64),
    id: v.request_id === undefined ? undefined : uuid(v.request_id),
    payload: v.payload,
  }
}

export function client(raw: string): ClientFrame {
  const { type, id, payload } = envelope(raw)
  if (type === 'session.attach') {
    check(id !== undefined)
    const body = shape(payload, ['session_id', 'ticket'])
    return {
      v: 1,
      type,
      request_id: id,
      payload: { session_id: uuid(body.session_id), ticket: ticket(body.ticket) },
    }
  }
  check(id === undefined)
  if (type === 'terminal.resize') return { v: 1, type, payload: size(payload) }
  if (type === 'terminal.ack') {
    const body = shape(payload, ['consumed_bytes'])
    return { v: 1, type, payload: { consumed_bytes: count(body.consumed_bytes) } }
  }
  if (type === 'session.close') {
    const body = shape(payload, ['reason'])
    return { v: 1, type, payload: { reason: reason(body.reason) } }
  }
  throw new Fault()
}

export function encodeClient(frame: ClientFrame): string {
  return JSON.stringify(client(JSON.stringify(frame)))
}

export function relay(raw: string): RelayFrame {
  const { type, id, payload } = envelope(raw)
  if (type === 'session.ready') {
    check(id !== undefined)
    const body = shape(payload, ['session_id', 'cols', 'rows', 'output_window_bytes'])
    check(body.output_window_bytes === WINDOW)
    return {
      v: 1,
      type,
      request_id: id,
      payload: {
        ...size({ cols: body.cols, rows: body.rows }),
        session_id: uuid(body.session_id),
        output_window_bytes: WINDOW,
      },
    }
  }
  if (type === 'session.closed') {
    check(id === undefined)
    const body = shape(payload, ['reason'], ['exit_code'])
    return {
      v: 1,
      type,
      payload: {
        reason: reason(body.reason),
        ...(body.exit_code === undefined
          ? {}
          : { exit_code: integer(body.exit_code, 0, 0xffffffff) }),
      },
    }
  }
  if (type === 'error') {
    const e = shape(payload, ['code', 'fatal', 'retryable'])
    check(
      typeof e.code === 'string' && typeof e.fatal === 'boolean' && typeof e.retryable === 'boolean',
    )
    const code = codes.find((code) => code === e.code) ?? 'unknown'
    return {
      v: 1,
      type,
      ...(id === undefined ? {} : { request_id: id }),
      payload: { code, fatal: e.fatal, retryable: code !== 'unknown' && e.retryable },
    }
  }
  throw new Fault()
}
