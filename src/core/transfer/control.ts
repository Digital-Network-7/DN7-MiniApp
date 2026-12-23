import { check, Fault } from '../fault'
import { uuid } from '../json'
import {
  allowed,
  correlate,
  create,
  destination,
  issued,
  status,
  stopped,
  type Create,
  type Issued,
  type Policy,
  type Status,
  type Target,
} from './wire'

export type Invalidate = (onInvalidate: () => void) => () => void
export interface Control {
  readonly targets: readonly Target[]
  prepare(request: Create): Promise<Intent>
}

// Keep cookies, CSRF, idempotency keys and the pending grant in closures.
// No caller can supply a remote task ID or choose the recovery body.
export interface Intent {
  readonly target: Target
  readonly request: Create
  readonly watch: Invalidate
  readonly current: () => void
  readonly id: () => string | undefined
  readonly record: () => Status | undefined
  issue(): Promise<void>
  consume(now: number): Issued
  verify(): Promise<Status>
  cancel(): Promise<Status>
}

type Call = (
  suffix: string,
  expected: number,
  method: 'GET' | 'POST' | 'DELETE',
  body?: string,
  key?: string,
) => Promise<string>

export function control(
  targets: readonly Target[],
  policy: Policy,
  send: Call,
  current: () => void,
  watch: Invalidate,
  newId: () => Promise<string>,
  authorize: (deviceId: string) => Promise<() => void>,
): Control {
  return Object.freeze({
    targets,
    async prepare(input: Create) {
      current()
      const request = create(JSON.stringify(input))
      const target = targets.find((item) => item.device_id === request.device_id)
      check(target, 'denied')
      allowed(request, target, policy)
      const eligible = await authorize(request.device_id)
      current()
      const body = JSON.stringify(request)
      const key = uuid(await newId())
      current()
      eligible()

      let attempted = false
      let settled = false
      let rejected = false
      let grant: Issued | undefined
      let id: string | undefined
      let latest: Status | undefined
      let cancellation: Promise<Status> | undefined

      const apply = (raw: string) => {
        current()
        const state = correlate(status(raw), request, id, target.max_bytes, latest)
        id = state.transfer_id
        latest = state
        return state
      }
      const verify = async () => {
        current()
        check(settled && !rejected, 'closed')
        // Recovery after a lost or invalid response is read-only. A matching
        // pending record cannot authorize another POST or release a new ticket.
        return apply(
          id ? await send('/' + id, 200, 'GET') : await send('/status', 200, 'POST', body, key),
        )
      }
      const cancel = async () => {
        current()
        check(settled, 'closed')
        grant = undefined
        const state = latest ?? (!id ? await verify() : undefined)
        if (state && stopped(state)) return state
        check(id)
        return apply(await send('/' + id, 200, 'DELETE'))
      }

      return Object.freeze({
        target,
        request,
        watch,
        current() {
          current()
          allowed(request, target, policy)
        },
        id: () => id,
        record: () => latest,
        async issue() {
          current()
          check(!attempted, 'closed')
          allowed(request, target, policy)
          attempted = true
          try {
            eligible()
            const data = issued(await send('', 201, 'POST', body, key), policy)
            current()
            check(
              data.operation === request.operation &&
                data.relay_url ===
                  target.relay_origin + '/transfer/v1/' + request.operation + '/' + data.transfer_id,
              'unapproved',
            )
            id = data.transfer_id
            grant = data
          } catch (error) {
            rejected = error instanceof Fault && error.problem === 'denied'
            throw error
          } finally {
            settled = true
          }
        },
        consume(now: number) {
          current()
          eligible()
          const data = grant
          grant = undefined
          check(data && !cancellation && !latest, 'closed')
          destination(request, target, policy, data, now)
          return data
        },
        verify,
        cancel: async () => {
          check(settled && !rejected, 'closed')
          if (!cancellation) cancellation = cancel()
          return cancellation
        },
      })
    },
  })
}
