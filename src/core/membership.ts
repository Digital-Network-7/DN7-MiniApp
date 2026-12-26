import { atMost, count, sum } from './binary'
import { check } from './fault'
import { integer, oneOf, shape } from './json'

const order = ['free', 'pro', 'ultra'] as const
type Plan = (typeof order)[number]
const names: Record<Plan, string> = { free: 'Free', pro: 'Pro', ultra: 'Ultra' }
const time = (value: unknown) => integer(value, 0, 253402300799)

function period(raw: unknown) {
  const data = shape(raw, ['starts_at', 'ends_at'])
  const start = time(data.starts_at),
    end = time(data.ends_at)
  const date = new Date(start * 1000)
  const year = date.getUTCFullYear(),
    month = date.getUTCMonth()
  check(start * 1000 === Date.UTC(year, month, 1))
  check(end * 1000 === Date.UTC(year, month + 1, 1))
  return { start, end }
}

function reading(raw: unknown) {
  const data = shape(raw, [
    'uploaded_bytes',
    'downloaded_bytes',
    'high_speed_bytes',
    'reserved_bytes',
    'as_of',
  ])
  const metrics = {
    uploaded: count(data.uploaded_bytes),
    downloaded: count(data.downloaded_bytes),
    high: count(data.high_speed_bytes),
    reserved: count(data.reserved_bytes),
    at: time(data.as_of),
  }
  check(atMost(metrics.high, sum(metrics.uploaded, metrics.downloaded)))
  // Each reservation is still unspent. Combined high-speed credit must
  // fit one Server counter even after a downgrade during the same month.
  sum(metrics.high, metrics.reserved)
  return metrics
}

function tier(raw: unknown) {
  const fields = shape(raw, [
    'plan',
    'monthly_fen',
    'yearly_fen',
    'speed_mbps',
    'priority',
    'monthly_high_speed_bytes',
    'overage_kbps',
  ])
  const id = oneOf(fields.plan, order)
  const monthly = integer(fields.monthly_fen, 0, 0xffffffff),
    yearly = integer(fields.yearly_fen, 0, 0xffffffff)
  check(id === 'free' ? monthly === 0 && yearly === 0 : monthly > 0 && yearly > 0)
  return {
    id,
    monthly,
    yearly,
    speed: integer(fields.speed_mbps, 1, 0xffffffff),
    priority: integer(fields.priority, 1, 3),
    allowance:
      fields.monthly_high_speed_bytes === null ? null : count(fields.monthly_high_speed_bytes),
    overage: fields.overage_kbps === null ? null : integer(fields.overage_kbps, 1, 0xffffffff),
  }
}

export function membership(raw: unknown) {
  const body = shape(raw, ['plan', 'revision', 'starts_at', 'ends_at', 'period', 'usage', 'plans'])
  const plan = oneOf(body.plan, order)
  const revision = integer(body.revision, 1)
  const start = time(body.starts_at)
  const end = body.ends_at === null ? null : time(body.ends_at)
  check(plan === 'free' ? end === null : end !== null && end > start)
  const window = body.period === null ? null : period(body.period)
  const usage = body.usage === null ? null : reading(body.usage)
  if (usage) check(window && usage.at >= window.start && usage.at < window.end)
  check(Array.isArray(body.plans) && body.plans.length === 3)
  const options = body.plans.map(tier)
  check(new Set(options.map((option) => option.id)).size === 3)
  check(new Set(options.map((option) => option.priority)).size === 3)
  const plans = order.map((id) => options.find((option) => option.id === id)!)
  return { plan, revision, start, end, window, usage, plans }
}

type Snapshot = ReturnType<typeof membership>
function cost(fen: number) {
  const fraction = fen % 100
  return '¥' + Math.floor(fen / 100) + (fraction ? '.' + String(fraction).padStart(2, '0') : '')
}
function utc(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
}

// Keep u64 measurements as decimal strings. Use a larger unit only when
// the conversion is exact, including the largest possible counter.
function bytes(value: string) {
  for (const [unit, size] of [
    ['TB', 12],
    ['GB', 9],
    ['MB', 6],
    ['KB', 3],
  ] as const) {
    if (value.length > size && value.endsWith('0'.repeat(size)))
      return value.slice(0, -size) + ' ' + unit
  }
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' B'
}

function benefits(plan: Plan) {
  return plan === 'free' ? { speed: '高速', priority: '常规' } : { speed: '极速', priority: '优先' }
}

export function present(snapshot: Snapshot) {
  const { plan, end, window, usage } = snapshot
  const current = benefits(plan)
  return {
    current: names[plan],
    validity: end === null ? '当前为免费方案' : '有效期至 ' + utc(end),
    currentSpeed: current.speed,
    currentRank: current.priority,
    period: window ? utc(window.start).slice(0, 7) + ' · UTC 自然月' : '统计周期待确认',
    asOf: usage ? '更新于 ' + utc(usage.at) : '',
    usage: usage
      ? [
          { label: '高速用量', value: bytes(usage.high) },
          { label: '已预留', value: bytes(usage.reserved) },
          { label: '上传', value: bytes(usage.uploaded) },
          { label: '下载', value: bytes(usage.downloaded) },
        ]
      : [],
    tiers: snapshot.plans.map((option) => ({
      name: names[option.id],
      selected: plan === option.id,
      price:
        option.id === 'free'
          ? '免费'
          : cost(option.monthly) + ' / 月　' + cost(option.yearly) + ' / 年',
      ...benefits(option.id),
      networks:
        option.id === 'free'
          ? '1 个中国大陆私网'
          : (option.id === 'pro' ? '2' : '5') + ' 个私网，可选中国大陆或境外',
      allowance: option.allowance === null ? '' : '月高速流量 ' + bytes(option.allowance),
      overage: option.overage === null ? '' : '超额后限速',
    })),
  }
}

export type PlanView = ReturnType<typeof present>
