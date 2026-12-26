export type Problem =
  | 'invalid'
  | 'conflict'
  | 'unchanged'
  | 'duplicate'
  | 'wrong-session'
  | 'unapproved'
  | 'unavailable'
  | 'relay-unavailable'
  | 'expired'
  | 'denied'
  | 'uncertain'
  | 'interrupted'
  | 'overloaded'
  | 'closed'
  | 'clock'
  | 'name-year'
  | 'signup-expired'

export class Fault extends Error {
  constructor(readonly problem: Problem = 'invalid') {
    super('DN7 request failed')
  }
}
export function check(condition: unknown, code: Problem = 'invalid'): asserts condition {
  if (!condition) throw new Fault(code)
}
export function problem(error: unknown): Problem {
  return error instanceof Fault ? error.problem : 'unavailable'
}
