import assert from 'node:assert/strict'
import test from 'node:test'
import { entitlements as source } from './catalog.mjs'
import adapter from '../dist/core/membership.js'

const { membership, present } = adapter
const meter = {
  uploaded_bytes: '18446744072709551615',
  downloaded_bytes: '1000000000',
  high_speed_bytes: '9007199254740993',
  reserved_bytes: '0',
  as_of: source.starts_at,
}
test('read-only Free, Pro and Ultra stay sorted and do not invent unreported usage or monthly limits', () => {
  const view = present(membership({ ...source, plans: [...source.plans].reverse() }))
  assert.equal(view.current, 'Free')
  assert.equal(view.currentSpeed, '高速')
  assert.equal(view.currentRank, '常规')
  assert.equal(view.period, '2027-01 · UTC 自然月')
  assert.equal(view.asOf, '')
  assert.deepEqual(view.usage, [])
  assert.deepEqual(
    view.tiers.map((t) => [t.name, t.selected, t.price, t.speed, t.priority]),
    [
      ['Free', true, '免费', '高速', '常规'],
      ['Pro', false, '¥0.99 / 月　¥9.90 / 年', '极速', '优先'],
      ['Ultra', false, '¥9.90 / 月　¥99 / 年', '极速', '优先'],
    ],
  )
  assert.ok(view.tiers.every((t) => !t.allowance && !t.overage))
  assert.equal(present(membership({ ...source, period: null })).period, '统计周期待确认')
})
test('summary and comparison labels follow the plan even when rates and ranks change', () => {
  const plans = source.plans.map((tier, index) => ({
    ...tier,
    speed_mbps: 50,
    priority: index + 1,
  }))
  for (const [plan, speed, priority] of [
    ['free', '高速', '常规'],
    ['pro', '极速', '优先'],
    ['ultra', '极速', '优先'],
  ]) {
    const ends_at = plan === 'free' ? null : source.period.ends_at
    const view = present(membership({ ...source, plan, plans, ends_at }))
    const selected = view.tiers.find((tier) => tier.selected)
    assert.deepEqual([view.currentSpeed, view.currentRank], [speed, priority])
    assert.deepEqual([selected.speed, selected.priority], [speed, priority])
  }
})
test('the regular Pro price comes from the refreshed catalog with no entitlement change', () => {
  const regular = structuredClone(source)
  const pro = regular.plans.find((tier) => tier.plan === 'pro')
  pro.monthly_fen = 299
  pro.yearly_fen = 2990
  const view = present(membership(regular))
  assert.equal(view.tiers[1].price, '¥2.99 / 月　¥29.90 / 年')
  assert.equal(view.current, 'Free')
})
test('meter counters retain every byte and only exact conversions use SI units', () => {
  const input = structuredClone(source)
  input.plans[1].monthly_high_speed_bytes = '1000000000000'
  input.plans[1].overage_kbps = 2048
  const view = present(
    membership({ ...input, plan: 'pro', ends_at: source.period.ends_at, usage: meter }),
  )
  assert.equal(view.current, 'Pro')
  assert.equal(view.validity, '有效期至 2027-02-01 00:00:00 UTC')
  assert.equal(view.tiers[1].allowance, '月高速流量 1 TB')
  assert.equal(view.tiers[1].overage, '超额后限速')
  assert.equal(view.asOf, '更新于 2027-01-01 00:00:00 UTC')
  assert.deepEqual(
    view.usage.map((r) => r.value),
    ['9,007,199,254,740,993 B', '0 B', '18,446,744,072,709,551,615 B', '1 GB'],
  )
})
test('a meter needs a genuine UTC calendar month and a reading within it', () => {
  const start = Date.UTC(2028, 1, 1) / 1000,
    end = Date.UTC(2028, 2, 1) / 1000
  const month = { starts_at: start, ends_at: end }
  for (const at of [start, end - 1])
    assert.equal(
      membership({ ...source, period: month, usage: { ...meter, as_of: at } }).usage.at,
      at,
    )
  for (const at of [start - 1, end, null, 1.2])
    assert.throws(() => membership({ ...source, period: month, usage: { ...meter, as_of: at } }))
  for (const period of [
    null,
    { ...month, starts_at: start + 1 },
    { ...month, ends_at: end - 86400 },
    {},
    { ...month, extra: true },
  ]) {
    assert.throws(() => membership({ ...source, period, usage: { ...meter, as_of: start + 1 } }))
  }
  for (const value of ['-1', 1, 1.5, '00', '18446744073709551616', null]) {
    assert.throws(() => membership({ ...source, usage: { ...meter, uploaded_bytes: value } }))
  }
})
test('reject invalid or ambiguous plans, pricing, terms and priority', () => {
  for (const patch of [
    { ends_at: source.starts_at + 5 },
    { plan: 'other' },
    { plan: 'pro' },
    { plan: 'pro', ends_at: source.starts_at },
    { revision: 0 },
    { revision: 2 ** 53 },
    { plans: source.plans.slice(1) },
    { extra: {} },
    { usage: [] },
  ])
    assert.throws(() => membership({ ...source, ...patch }))
  for (const [index, patch] of [
    [0, { monthly_fen: 99 }],
    [0, { yearly_fen: 1 }],
    [1, { monthly_fen: 0 }],
    [1, { yearly_fen: -1 }],
    [1, { monthly_fen: 0.99 }],
    [2, { speed_mbps: 0 }],
    [2, { priority: 2 }],
    [2, { priority: 4 }],
    [1, { plan: 'ultra' }],
    [2, { monthly_high_speed_bytes: 1 }],
    [1, { overage_kbps: 0 }],
    [1, { extra: 1 }],
  ]) {
    const data = structuredClone(source)
    Object.assign(data.plans[index], patch)
    assert.throws(() => membership(data))
  }
})
test('metered plan totals match the Server u64 subsets and reservation rules', () => {
  const max = '18446744073709551615'
  const usage = (up, down, high, reserved) =>
    membership({
      ...source,
      usage: {
        uploaded_bytes: up,
        downloaded_bytes: down,
        high_speed_bytes: high,
        reserved_bytes: reserved,
        as_of: source.starts_at,
      },
    }).usage
  assert.equal(usage(max, '0', max, '0').high, max)
  assert.equal(usage('0', '0', '0', max).reserved, max)
  assert.equal(usage('0', '1', '1', '18446744073709551614').reserved, '18446744073709551614')
  assert.throws(() => usage(max, '1', '0', '0'))
  assert.throws(() => usage('9007199254740992', '0', '9007199254740993', '0'))
  assert.throws(() => usage(max, '0', max, '1'))
})
