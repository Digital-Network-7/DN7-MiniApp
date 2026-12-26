import { check, problem } from '../core/fault'
import { oneOf, shape } from '../core/json'
import {
  matches,
  periods,
  policy,
  type Episode,
  type MonitorControl,
  type Period,
  type Policy,
  type Report,
} from '../core/monitor'
import type { Clock } from '../core/terminal'

const PAGE = 8
const TTL = 120_000
type Mode = 'summary' | 'enable' | 'change' | 'disable' | 'stale'
interface Hooks {
  nonce(): string
  draw(view: MonitorView): void
  exit(): Promise<void>
  expired(): void
}
const labels = {
  cpu: 'CPU 使用率过高',
  memory: '内存使用率过高',
  disk: '根磁盘使用率过高',
  offline: '心跳中断',
  no_data: '采样中断',
}
const outcomes = {
  recovered: '已恢复',
  rules_changed: '规则已变更',
  disabled: '已停止记录',
  offline: '设备离线',
  revoked: '已撤销',
}

function time(at: number | null) {
  if (at === null) return '暂无记录'
  return new Date((at + 28800) * 1000).toISOString().slice(5, 19).replace('T', ' ')
}
function fraction(point: number | null) {
  return point === null ? '—' : String(point / 100) + '%'
}
function amount(value: string | null, unit = ' B') {
  return value === null ? '—' : value.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + unit
}
function entry(e: Episode, key: number) {
  return {
    key,
    title: labels[e.kind],
    detail:
      e.threshold === null ? '' : '触发时 ' + fraction(e.observed) + ' · 阈值 ' + e.threshold + '%',
    range: time(e.start) + (e.end === null ? '' : ' 至 ' + time(e.end)),
    result: e.outcome === null ? '' : outcomes[e.outcome],
  }
}
function display(report: Report, page: number) {
  const { history: h, events, rule } = report
  const limit = Math.ceil(h.items.length / PAGE)
  const interrupted = events.active.some((a) => a.kind === 'offline' || a.kind === 'no_data')
  // History contains interval means. Never substitute an older interval or
  // infer recovery from a missing or below-threshold measurement.
  const latest =
    report.sample === null ? undefined : h.items[Math.floor((report.sample - h.start) / h.step)]
  const cpuNote =
    interrupted || !events.active.some((a) => a.kind === 'cpu')
      ? ''
      : latest?.cpu == null
        ? '最近采样区间没有 CPU 读数，等待新的 CPU 数据确认告警是否恢复。'
        : '最近采样区间 CPU 均值 ' + fraction(latest.cpu)
  const rows = h.items
    .slice()
    .reverse()
    .slice(page * PAGE, (page + 1) * PAGE)
    .map((sample, index) => {
      const position = h.items.length - 1 - page * PAGE - index
      return {
        at: time(h.start + position * h.step),
        samples: sample?.samples ?? 0,
        details: sample
          ? 'CPU ' +
            fraction(sample.cpu) +
            ' · 内存 ' +
            fraction(sample.memory) +
            ' · 磁盘 ' +
            fraction(sample.disk)
          : '未采集',
        rates: sample
          ? '收 ' + amount(sample.rx, ' bit/s') + ' · 发 ' + amount(sample.tx, ' bit/s')
          : '',
      }
    })
  return {
    enabled: rule.enabled,
    capable: report.capable,
    online: report.online,
    asOf: time(report.now),
    sample: time(report.sample),
    heartbeat: time(report.heartbeat),
    cpu: rule.cpu_percent,
    memory: rule.memory_percent,
    disk: rule.disk_percent,
    show: report.revision > 1,
    period: h.period,
    rows,
    coverage: h.seconds === 0 ? '无可比区间' : h.seconds + ' 秒',
    received: amount(h.received),
    sent: amount(h.sent),
    page: page + 1,
    pages: limit,
    interrupted,
    cpuNote,
    active: events.active.map(entry),
    recent: events.recent.map(entry),
    more: events.next !== null,
  }
}
export interface MonitorView {
  name: string
  token: string
  busy: boolean
  mode: Mode
  message: string
  older: boolean
  detail: ReturnType<typeof display> | null
}

function thresholds(fields: Record<string, unknown>, mode: Mode, previous: Policy) {
  const stop = mode === 'disable'
  const values = shape(fields, stop ? ['confirm'] : ['confirm', 'cpu', 'memory', 'disk'])
  check(Array.isArray(values.confirm) && values.confirm.length === 1 && values.confirm[0] === 'yes')
  if (stop) return { ...previous, enabled: false }
  const read = (v: unknown) => {
    check(typeof v === 'string' && /^(?:[1-9][0-9]?|100)$/.test(v))
    return Number(v)
  }
  const next = policy({
    enabled: true,
    cpu_percent: read(values.cpu),
    memory_percent: read(values.memory),
    disk_percent: read(values.disk),
  })
  check(!matches(previous, next), 'unchanged')
  return next
}

export class MonitorPanel {
  private token = ''
  private closed = false
  private mode: Mode = 'summary'
  private busy = false
  private current: Report | undefined
  private page = 0
  private older = false
  private message = ''
  private started = 0
  private cancel: (() => void) | undefined

  constructor(
    private readonly api: MonitorControl,
    private readonly clock: Clock,
    private readonly hooks: Hooks,
  ) {}

  close() {
    this.closed = true
    this.forget()
  }
  private forget() {
    this.current = undefined
    this.cancel?.()
    this.cancel = undefined
    this.page = 0
    this.older = false
    this.message = ''
  }
  private draw() {
    if (this.closed) return
    this.token = this.hooks.nonce()
    this.hooks.draw({
      name: this.api.name,
      token: this.token,
      mode: this.mode,
      busy: this.busy,
      message: this.message,
      older: this.older,
      detail: this.current ? display(this.current, this.page) : null,
    })
  }
  private stale(message: string) {
    this.forget()
    this.message = message
    this.mode = 'stale'
    this.draw()
  }
  private fresh() {
    const age = this.clock.now() - this.started
    return age >= 0 && age < TTL
  }
  async open() {
    await this.run('hour', null)
  }
  private async run(period: Period, before: string | null, save?: { data: Report; policy: Policy }) {
    this.forget()
    this.busy = true
    this.mode = 'summary'
    this.draw()
    this.started = this.clock.now()
    try {
      const data = save
        ? await this.api.save(save.data, save.policy, true)
        : await this.api.load(period, before)
      if (this.closed) return
      this.busy = false
      if (!this.fresh()) return this.stale('记录已过期，请刷新核对。')
      this.current = data
      this.older = before !== null
      this.cancel = this.clock.after(TTL - (this.clock.now() - this.started), () => {
        if (!this.closed && this.current === data) this.stale('记录已过期，请刷新核对。')
      })
      this.draw()
    } catch (error) {
      if (this.closed) return
      this.busy = false
      switch (problem(error)) {
        case 'wrong-session':
          this.hooks.expired()
          return
        case 'uncertain':
          this.stale('保存结果待确认，请重新读取。系统不会自动重复提交。')
          return
        case 'denied':
          this.stale('当前安装的监控不可用，请返回设备列表核对。')
          return
        case 'conflict':
          this.stale('设备或设置已变化，请重新读取后确认。')
          return
        default:
          this.stale('无法核对监控数据，请稍后刷新。')
      }
    }
  }
  async action(token: string, action: string, key: string, fields?: Record<string, unknown>) {
    if (this.closed || this.busy || token !== this.token) return
    if (action === 'exit') {
      this.close()
      await this.hooks.exit()
      return
    }
    const report = this.current
    if (action === 'reload' && (this.mode === 'stale' || this.mode === 'summary')) {
      await this.run(report?.history.period ?? 'hour', null)
      return
    }
    if (!report) return
    if (!this.fresh()) return this.stale('记录已过期，请刷新核对。')
    this.message = ''
    if (this.mode !== 'summary') {
      if (action === 'back') this.mode = 'summary'
      else if (action === 'save' && fields) {
        try {
          const rule = thresholds(fields, this.mode, report.rule)
          await this.run('hour', null, { data: report, policy: rule })
          return
        } catch (error) {
          this.message =
            problem(error) === 'unchanged' ? '请调整阈值后再保存。' : '请核对整数阈值和确认选项。'
        }
      } else return
    } else if (action === 'enable' && !report.rule.enabled && report.capable) this.mode = 'enable'
    else if ((action === 'change' || action === 'disable') && report.rule.enabled) this.mode = action
    else if (report.revision > 1) {
      if (action === 'window' && periods.some((p) => p === key))
        return this.run(oneOf(key, periods), null)
      if (action === 'older' && report.events.next)
        return this.run(report.history.period, report.events.next)
      if (action === 'next' && (this.page + 1) * PAGE < report.history.items.length) this.page++
      else if (action === 'previous' && this.page > 0) this.page--
      else return
    } else return
    this.draw()
  }
}
