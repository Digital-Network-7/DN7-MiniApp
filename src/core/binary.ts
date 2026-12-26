import { check, Fault } from './fault'

export const FRAME = 32768
export const INPUT = 65536
export const WINDOW = 262144
export const JSON_BYTES = 16384

export function length(text: string): number {
  let bytes = 0
  for (const scalar of text) {
    const cp = scalar.codePointAt(0)!
    check(cp < 0xd800 || cp > 0xdfff)
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4
  }
  return bytes
}

export function encode(text: string): Uint8Array {
  const result = new Uint8Array(length(text))
  let i = 0
  for (const scalar of text) {
    const cp = scalar.codePointAt(0)!
    if (cp < 128) result[i++] = cp
    else {
      if (cp >= 65536) {
        result[i++] = 0xf0 | (cp >> 18)
        result[i++] = 0x80 | ((cp >> 12) & 63)
      } else if (cp >= 2048) result[i++] = 0xe0 | (cp >> 12)
      if (cp >= 2048) result[i++] = 0x80 | ((cp >> 6) & 63)
      else result[i++] = 0xc0 | (cp >> 6)
      result[i++] = 0x80 | (cp & 63)
    }
  }
  return result
}

// Preserve partial UTF-8 across output frames. Replacement is for display
// only. Terminal credit always counts the original bytes.
export class Utf8 {
  private value = 0
  private needed = 0
  private low = 0x80
  private high = 0xbf
  constructor(private readonly fatal = false) {}
  private reset() {
    this.value = 0
    this.needed = 0
    this.low = 0x80
    this.high = 0xbf
  }
  private malformed() {
    this.reset()
    if (this.fatal) throw new Fault()
    return '\uFFFD'
  }
  append(input: Uint8Array): string {
    let result = ''
    for (let i = 0; i < input.length; i++) {
      const b = input[i]!
      if (this.needed) {
        if (b < this.low || b > this.high) {
          result += this.malformed()
          i--
          continue
        }
        this.low = 0x80
        this.high = 0xbf
        this.value = (this.value << 6) | (b & 63)
        if (--this.needed === 0) {
          result += String.fromCodePoint(this.value)
          this.reset()
        }
      } else if (b < 128) result += String.fromCharCode(b)
      else if (b >= 0xc2 && b <= 0xdf) {
        this.value = b & 31
        this.needed = 1
      } else if (b >= 0xe0 && b <= 0xef) {
        this.value = b & 15
        this.needed = 2
        if (b === 0xe0) this.low = 0xa0
        if (b === 0xed) this.high = 0x9f
      } else if (b >= 0xf0 && b <= 0xf4) {
        this.value = b & 7
        this.needed = 3
        if (b === 0xf0) this.low = 0x90
        if (b === 0xf4) this.high = 0x8f
      } else result += this.malformed()
    }
    return result
  }
  finish() {
    return this.needed ? this.malformed() : ''
  }
}

export function decode(bytes: Uint8Array): string {
  const stream = new Utf8(true)
  return stream.append(bytes) + stream.finish()
}

export const keys = {
  esc: '\u001b',
  tab: '\t',
  enter: '\r',
  backspace: '\x7f',
  up: '\u001b[A',
  down: '\u001b[B',
  left: '\u001b[D',
  right: '\u001b[C',
  interrupt: '\x03',
  eof: '\x04',
  clear: '\x0c',
  home: '\u001b[H',
  end: '\u001b[F',
  pageUp: '\u001b[5~',
  pageDown: '\u001b[6~',
} as const

export function shortcut(key: string): string {
  check(Object.prototype.hasOwnProperty.call(keys, key))
  return keys[key as keyof typeof keys]
}
export function control(key: string): string {
  check(key.length === 1 && /^[a-zA-Z@\[\\\]^_?]$/.test(key))
  return key === '?' ? '\x7f' : String.fromCharCode(key.toUpperCase().charCodeAt(0) & 31)
}

export function chunks(text: string): Uint8Array[] {
  check(text.length <= INPUT && length(text) <= INPUT, 'overloaded')
  const data = encode(text)
  const frames: Uint8Array[] = []
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + FRAME, data.length)
    while (end < data.length && (data[end]! & 0xc0) === 0x80) end--
    frames.push(data.slice(start, end))
    start = end
  }
  return frames
}

export function count(value: unknown): string {
  check(typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value))
  check(value.length < 20 || value <= '18446744073709551615')
  return value
}
// Compare and add canonical decimal u64 inputs without lossy number conversion.
export function atMost(a: string, b: string) {
  return a.length === b.length ? a <= b : a.length < b.length
}
export function sum(a: string, b: string) {
  count(a)
  count(b)
  let carry = 0,
    result = ''
  for (let i = a.length - 1, j = b.length - 1; i >= 0 || j >= 0 || carry; i--, j--) {
    const n = Number(a[i] ?? 0) + Number(b[j] ?? 0) + carry
    result = String(n % 10) + result
    carry = Math.floor(n / 10)
  }
  return count(result)
}

export function advance(total: string, bytes: number): string {
  check(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= WINDOW)
  return sum(total, String(bytes))
}

// ES2019 runtimes cannot assume BigInt. Keep the remainder in decimal,
// including a possible 21st intermediate digit during long division.
function difference(a: string, b: string) {
  let borrow = 0,
    result = ''
  for (let i = a.length - 1, j = b.length - 1; i >= 0; i--, j--) {
    const digit = Number(a[i]) - Number(b[j] ?? 0) - borrow
    borrow = digit < 0 ? 1 : 0
    result = String(digit + 10 * borrow) + result
  }
  check(!borrow)
  return result.replace(/^0+(?=\d)/, '')
}

// Match the monitor's floor(used * 10,000 / total), including full u64 values.
export function usageBasisPoints(part: string, total: string, available = false) {
  check(atMost(count(part), count(total)) && total !== '0')
  let remainder = available ? difference(total, part) : part
  if (remainder === total) return 10_000
  let result = 0
  for (let i = 0; i < 4; i++) {
    result *= 10
    if (remainder === '0') continue
    remainder += '0'
    while (atMost(total, remainder)) {
      remainder = difference(remainder, total)
      result++
    }
  }
  return result
}
