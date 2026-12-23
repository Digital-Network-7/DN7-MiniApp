import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import wire from '../dist/core/wire.js'
import json from '../dist/core/json.js'
import binary from '../dist/core/binary.js'
import { validRelay, validateSettings } from '../scripts/destinations.mjs'

const { cases, vectors, commit } = JSON.parse(
  readFileSync(new URL('./fixtures/terminal-v1.json', import.meta.url)),
)
const codecs = {
  client: wire.client,
  relay: wire.relay,
  request: wire.request,
  issued: (value) => wire.issued(value, validRelay),
}
test('terminal baseline', () => {
  assert.equal(commit, '646b66636c5830730f5f8c85bf37d4353b3d3d95e4492fb0bf526b93d5f6f147')
  assert.equal(cases.length, 59)
})
for (const { kind, direction, name, raw } of cases) {
  test([kind, direction, name].join('/'), () => {
    const read = codecs[direction]
    if (kind === 'invalid') assert.throws(() => read(raw))
    else if (kind === 'receive-only') {
      const data = read(raw)
      assert.deepEqual(data.payload, { code: 'unknown', fatal: true, retryable: false })
      assert.equal(JSON.stringify(data).includes('future.private_text'), false)
    } else {
      const data = read(raw)
      assert.deepEqual(data, JSON.parse(raw))
      if (direction === 'client') assert.deepEqual(JSON.parse(wire.encodeClient(data)), data)
    }
  })
}
test('bounded parsing preserves lexical rules before schema validation', () => {
  for (const s of [
    '{"x":1,"\\u0078":2}',
    '{"p":{"x":1,"x":2}}',
    '[1,]',
    '0.0',
    '1e0',
    '-0',
    '01',
    '+1',
    'true true',
    '"\\uDC00"',
    '"\uDC00"',
    '['.repeat(18) + ']'.repeat(18),
  ]) {
    assert.throws(() => json.parse(s))
  }
  assert.equal(json.parse('"🐈"', 6), '🐈')
  assert.throws(() => json.parse('"🐈"', 5))
  assert.throws(() => wire.request(' '.repeat(16385)))
  const raw = JSON.parse(cases.find((f) => f.name === 'issued.json').raw)
  assert.throws(() => wire.issued(JSON.stringify(raw), () => false))
  for (const bad of [
    '2027-02-30T12:00:30.000Z',
    '2027-01-01T12:00:60.000Z',
    '2027-01-01T12:00:30.0Z',
  ]) {
    assert.throws(() => wire.issued(JSON.stringify({ ...raw, expires_at: bad }), validRelay))
  }
  assert.equal(
    wire.issued(JSON.stringify({ ...raw, ticket: 'x'.repeat(4094) }), validRelay).ticket.length,
    4094,
  )
  assert.throws(() => wire.issued(JSON.stringify({ ...raw, ticket: '🐈'.repeat(1024) }), validRelay))
})
test('the build permits only reviewed HTTPS and distinct WSS hosts', () => {
  const good = {
    origin: 'https://app.example.invalid',
    relays: ['wss://relay.example.invalid/ws/v1/terminal'],
  }
  assert.deepEqual(validateSettings(good), good)
  for (const bad of [
    { ...good, secret: 'credential' },
    { ...good, origin: 'http://bad.example.invalid' },
    { ...good, relays: [...good.relays, ...good.relays] },
    { ...good, relays: ['wss://APP.example.invalid:444/ws/v1/terminal'] },
  ]) {
    assert.throws(() => validateSettings(bad))
  }
})
test('display decoding matches streaming UTF-8, including resets, for the Core vectors', () => {
  for (const group of Object.values(vectors)) {
    const decoder = new binary.Utf8()
    const reference = new TextDecoder('utf-8', { ignoreBOM: true })
    for (const hex of group) {
      const bytes = Buffer.from(hex, 'hex')
      assert.equal(decoder.append(bytes), reference.decode(bytes, { stream: true }))
    }
    assert.equal(decoder.finish(), reference.decode())
  }
  const text = '中文👩‍💻e\u0301🧩\r\n'
  const expected = Buffer.from(text)
  assert.deepEqual([...binary.encode(text)], [...expected])
  for (let i = 0; i <= expected.length; i++) {
    const d = new binary.Utf8()
    assert.equal(d.append(expected.slice(0, i)) + d.append(expected.slice(i)) + d.finish(), text)
  }
  for (const hex of ['c080', 'eda080', 'f4908080', 'e282', 'ff80', 'f08f9880', 'e0b041']) {
    const d = new binary.Utf8()
    const b = Buffer.from(hex, 'hex')
    assert.equal(d.append(b) + d.finish(), b.toString())
    assert.throws(() => binary.decode(b))
  }
})
test('byte accounting never wraps or uses a rounded floating-point total', () => {
  assert.equal(binary.advance('9007199254740991', 100), '9007199254741091')
  assert.equal(binary.advance('18446744073709551614', 1), '18446744073709551615')
  assert.throws(() => binary.advance('18446744073709551615', 1))
  assert.throws(() => binary.advance('01', 1))
})
test('touch input preserves scalars and control bytes without partial oversized pastes', () => {
  const source = 'a'.repeat(binary.FRAME - 1) + '🐈' + '中'.repeat(1000)
  const chunks = binary.chunks(source)
  assert.equal(chunks.map(binary.decode).join(''), source)
  assert.ok(chunks.every((chunk) => chunk.length <= binary.FRAME))
  assert.throws(() => binary.chunks('a'.repeat(binary.INPUT + 1)))
  assert.throws(() => binary.chunks('\uD800'))
  assert.throws(() => binary.control('ab'))
  assert.throws(() => binary.shortcut('toString'))
  assert.equal(binary.control('c'), '\x03')
  assert.equal(binary.control('?'), '\x7f')
  assert.equal(binary.control('['), '\x1b')
  assert.equal(binary.shortcut('up'), '\x1b[A')
  assert.equal(binary.shortcut('enter'), '\r')
})
test('portable decimal counters agree with Node exact arithmetic at carry boundaries', () => {
  const max = 18446744073709551615n
  const inputs = [
    0n,
    1n,
    9n,
    10n,
    9999n,
    2n ** 32n,
    2n ** 53n - 1n,
    2n ** 53n,
    2n ** 53n + 1n,
    2n ** 63n - 1n,
    max - 1n,
    max,
  ]
  for (const a of inputs)
    for (const b of inputs) {
      assert.equal(binary.atMost(String(a), String(b)), a <= b)
      if (a + b <= max) assert.equal(binary.sum(String(a), String(b)), String(a + b))
      else assert.throws(() => binary.sum(String(a), String(b)))
    }
  for (const bad of ['', '00', '+1', '-1', '1.1', '18446744073709551616']) {
    assert.throws(() => binary.sum(bad, '0'))
    assert.throws(() => binary.sum('0', bad))
  }
})
