import { check } from './fault'

// Device metadata only. No URL parsing, resolution or connection is performed.
// Server performs the final IDNA and host-policy validation.
function ipv4(value: string) {
  const parts = value.split('.')
  check(
    parts.length === 4 &&
      parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255),
  )
  return parts.map(Number)
}

function ipv6(value: string) {
  if (value.includes('.')) {
    const last = value.lastIndexOf(':') + 1
    const octets = ipv4(value.slice(last))
    const word = (i: number) => (octets[i]! * 256 + octets[i + 1]!).toString(16)
    value = value.slice(0, last) + word(0) + ':' + word(2)
  }
  const parts = value.split('::')
  check(parts.length <= 2)
  const words = (side: string) =>
    side
      ? side.split(':').map((part) => {
          check(/^[0-9a-f]{1,4}$/.test(part))
          return parseInt(part, 16)
        })
      : []
  const left = words(parts[0]!),
    right = words(parts[1] ?? '')
  const gap = 8 - left.length - right.length
  check(parts.length === 2 ? gap > 0 : gap === 0)
  const all = [...left, ...Array<number>(gap).fill(0), ...right]
  if (all.slice(0, 5).every((n) => n === 0) && all[5] === 65535) {
    const [a, b] = [all[6]!, all[7]!]
    return '::ffff:' + [a >>> 8, a & 255, b >>> 8, b & 255].join('.')
  }
  let best = -1,
    size = 1
  for (let i = 0; i < 8;) {
    if (all[i] !== 0) {
      i++
      continue
    }
    const first = i
    while (i < 8 && all[i] === 0) i++
    if (i - first > size) {
      best = first
      size = i - first
    }
  }
  const hex = all.map((n) => n.toString(16))
  return best === -1
    ? hex.join(':')
    : hex.slice(0, best).join(':') + '::' + hex.slice(best + size).join(':')
}

export function address(value: string): string {
  check(value.length <= 253 && /^[A-Za-z0-9:.-]+$/.test(value))
  const lower = value.toLowerCase()
  if (lower.includes(':')) return ipv6(lower)
  if (/^[0-9.]+$/.test(lower)) return ipv4(lower).join('.')
  const labels = lower.split('.')
  check(
    labels.every(
      (label) =>
        label.length > 0 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'),
    ),
  )
  check(!/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels[labels.length - 1]!))
  return lower
}
