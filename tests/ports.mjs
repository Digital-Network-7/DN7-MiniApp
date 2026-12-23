import { endpoint } from './shared.mjs'

export const settings = { origin: 'https://account.example.invalid', relays: [endpoint] }
export const bytes = (value) => Uint8Array.from(Buffer.from(value)).buffer
export function reply(
  body,
  statusCode = 200,
  header = { 'Content-Type': 'application/json; charset=utf-8' },
) {
  return { statusCode, data: bytes(JSON.stringify(body)), header }
}
export function fakeSocket() {
  const events = {}
  const frames = []
  const closed = []
  const detached = []
  const task = {
    send({ data, success }) {
      frames.push(data)
      success({})
    },
    close(options) {
      closed.push(options)
    },
  }
  for (const name of ['Open', 'Message', 'Error', 'Close']) {
    task['on' + name] = (callback) => {
      events[name] = callback
    }
    task['off' + name] = (callback) => {
      if (events[name] !== callback) throw Error('different callback')
      detached.push(name)
    }
  }
  return { task, events, frames, closed, detached }
}
