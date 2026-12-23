import { setImmediate } from 'node:timers/promises'

export const ids = Array.from(
  { length: 20 },
  (_, i) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
)
export const endpoint = 'wss://relay.example.invalid/ws/v1/terminal'
export const initial = { cols: 42, rows: 22 }
export const utc = Date.parse('2027-01-01T12:00:00.000Z')
export const grant = {
  session_id: ids[0],
  ticket: 'ONE_TIME_TEST_ONLY',
  relay_url: endpoint,
  expires_at: new Date(utc + 30000).toISOString(),
}
export const tick = () => setImmediate()
export function waitable() {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
export function clock() {
  let now = utc
  const jobs = new Map()
  return {
    now: () => now,
    pending: () => jobs.size,
    after: (ms, job) => {
      jobs.set(job, now + ms)
      return () => jobs.delete(job)
    },
    advance(ms) {
      const until = now + ms
      while (jobs.size > 0) {
        const [next, at] = [...jobs].sort((a, b) => a[1] - b[1])[0]
        if (at > until) break
        now = at
        jobs.delete(next)
        next()
      }
      now = until
    },
  }
}
