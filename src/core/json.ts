import { JSON_BYTES, length } from './binary'
import { check, Fault } from './fault'

export type Fields = Record<string, unknown>

// JSON.parse alone discards duplicate names and integer token spellings.
// Only count bytes after rejecting isolated UTF-16 surrogates. Short field
// names and the depth bound keep this scanner independent of native parsers.
export function parse(source: string, limit = JSON_BYTES, itemBytes?: number): unknown {
  check(typeof source === 'string' && source.length <= limit && length(source) <= limit)
  let at = 0
  const skip = () => {
    while (at < source.length && /[ \n\t\r]/.test(source[at]!)) at++
  }
  function string(): string {
    const start = at
    check(source[at++] === '"')
    while (at < source.length) {
      const c = source[at++]
      if (c === '\\') {
        at++
        continue
      }
      if (c === '"') {
        try {
          const value: unknown = JSON.parse(source.slice(start, at))
          check(typeof value === 'string')
          length(value)
          return value
        } catch {
          throw new Fault()
        }
      }
    }
    throw new Fault()
  }
  function token(level: number): unknown {
    check(level <= 16)
    skip()
    const c = source[at]
    if (c === '"') return string()
    if (c === '{') {
      at++
      skip()
      const data: Fields = Object.create(null)
      if (source[at] === '}') {
        at++
        return data
      }
      while (true) {
        const name = string()
        check(name.length <= 128 && !(name in data))
        skip()
        check(source[at++] === ':')
        data[name] = token(level + 1)
        skip()
        if (source[at] === '}') {
          at++
          return data
        }
        check(source[at++] === ',')
        skip()
      }
    }
    if (c === '[') {
      at++
      skip()
      const values: unknown[] = []
      if (source[at] === ']') {
        at++
        return values
      }
      while (true) {
        skip()
        const start = at
        values.push(token(level + 1))
        // Count the unmodified token, excluding separators and surrounding space.
        if (itemBytes !== undefined) check(length(source.slice(start, at)) <= itemBytes)
        skip()
        if (source[at] === ']') {
          at++
          return values
        }
        check(source[at++] === ',')
      }
    }
    if (source.startsWith('true', at)) {
      at += 4
      return true
    }
    if (source.startsWith('false', at)) {
      at += 5
      return false
    }
    if (source.startsWith('null', at)) {
      at += 4
      return null
    }
    const start = at
    while (at < source.length && /[0-9]/.test(source[at]!)) at++
    check(at > start && at - start <= 16 && (at - start === 1 || c !== '0'))
    const value = Number(source.slice(start, at))
    check(Number.isSafeInteger(value))
    return value
  }
  const value = token(0)
  skip()
  check(at === source.length)
  return value
}

export function shape(value: unknown, required: string[], optional: string[] = []): Fields {
  check(value !== null && typeof value === 'object' && !Array.isArray(value))
  const fields = value as Fields
  check(required.every((key) => Object.prototype.hasOwnProperty.call(fields, key)))
  check(Object.keys(fields).every((key) => required.includes(key) || optional.includes(key)))
  return fields
}
export function text(value: unknown, max = 256, min = 1): string {
  check(typeof value === 'string' && value.length <= 2 * max)
  const n = Array.from(value).length
  check(n >= min && n <= max)
  length(value)
  return value
}
export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max)
  return value
}
export function uuid(value: unknown): string {
  check(
    typeof value === 'string' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value),
  )
  return value
}
export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  check(typeof value === 'string' && allowed.includes(value as T))
  return value as T
}
export function timestamp(value: unknown): string {
  const expires = text(value, 24, 24)
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expires))
  const date = new Date(expires)
  check(Number.isFinite(date.getTime()) && date.toISOString() === expires)
  return expires
}
