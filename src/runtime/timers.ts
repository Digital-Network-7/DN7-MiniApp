import type { Clock } from '../core/terminal'
declare function setTimeout(job: () => void, ms: number): number
declare function clearTimeout(id: number): void

export const clock: Clock = {
  now: () => Date.now(),
  after(ms, job) {
    const id = setTimeout(job, ms)
    return () => clearTimeout(id)
  },
}
