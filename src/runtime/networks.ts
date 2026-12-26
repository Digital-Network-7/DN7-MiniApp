import { DeviceRequests, type DeviceView } from './network-requests'
import { problem, check } from '../core/fault'
import { oneOf } from '../core/json'
import {
  networkName,
  preferences,
  sorted,
  project,
  type Edit,
  type Snapshot,
  type NetworkControl,
} from '../core/networks'
import type { Clock } from '../core/terminal'

type Page = 'devices' | 'view' | 'new' | 'remove' | 'order' | 'stale'
type Row = {
  key: string
  name: string
  region: string
  current: string
  change: boolean
  later: string
  frozen: boolean
}
export interface NetworkView {
  token: string
  page: Page
  busy: boolean
  feedback: string
  rows: Row[]
  usage: string
  notice: string
  ends: string
  free: boolean
  create: boolean
  target: string
  changed: boolean
  devices: DeviceView | null
}
interface Hooks {
  nonce(): string
  draw(view: NetworkView): void
  exit(): Promise<void>
  expired(): void
}
const state = { eligible: '已保留', frozen_region: '分区冻结', frozen_limit: '超额冻结' }
const plans = { free: 'Free', pro: 'Pro', ultra: 'Ultra' }

export class NetworkPanel {
  private token = ''
  private closed = false
  private busy = false
  private page: Page = 'view'
  private feedback = ''
  private current: Snapshot | undefined
  private order: string[] = []
  private target = ''
  private devices: DeviceRequests | undefined
  private start = 0
  private due = 0
  private cancel: (() => void) | undefined

  constructor(
    private readonly api: NetworkControl,
    private readonly clock: Clock,
    private readonly hooks: Hooks,
  ) {}

  close() {
    this.closed = true
    this.forget()
  }
  private forget() {
    this.cancel?.()
    this.cancel = undefined
    this.current = undefined
    this.devices = undefined
    this.order = []
    this.target = ''
  }
  private stale(message: string) {
    this.forget()
    this.page = 'stale'
    this.feedback = message
  }
  private accept(data: Snapshot, started: number) {
    this.forget()
    this.current = data
    this.page = 'view'
    this.order = preferences(data.items)
    this.start = started
    const end = data.end
    const milestone =
      end && [7, 3, 1, 0].map((day) => end - day * 86400).find((t) => t > data.observed)
    const ms = milestone ? (milestone - data.observed) * 1000 : Infinity
    this.due = started + Math.min(300_000, ms)
    const now = this.clock.now()
    if (
      !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(this.due) ||
      now < started ||
      now >= this.due
    ) {
      this.stale('配置时效已过，请刷新核对。')
      return
    }
    this.cancel = this.clock.after(this.due - now, () => {
      if (this.closed || this.current !== data || this.busy) return
      this.stale('会员或配置可能已变化，请刷新核对。')
      this.draw()
    })
  }
  private draw() {
    if (this.closed) return
    this.token = this.hooks.nonce()
    const data = this.current
    const rows: Row[] = []
    if (data && !this.busy && !this.devices) {
      const now = project(data.plan, data.items, this.order)
      const later = project('free', data.items, this.order)
      for (const row of sorted(data.items, this.order)) {
        const current = now.get(row.id)!
        const future = later.get(row.id)!
        rows.push({
          key: String(rows.length),
          name: row.name,
          region: row.region === 'mainland' ? '中国大陆' : '境外',
          current: state[current],
          change: current !== row.state,
          later:
            data.end && (current === 'eligible' || future !== current)
              ? future !== 'eligible'
                ? state[future]
                : current === 'eligible'
                  ? '继续保留'
                  : '解除冻结'
              : '',
          frozen: current !== 'eligible',
        })
      }
    }
    this.hooks.draw({
      token: this.token,
      page: this.page,
      busy: this.busy,
      rows,
      devices: !this.busy && data && this.devices ? this.devices.view(data) : null,
      feedback: this.feedback,
      usage: data
        ? plans[data.plan] + ' · 已用 ' + (data.limit - data.remaining) + ' / ' + data.limit
        : '',
      notice: data?.notice ? '会员将在 ' + data.notice + ' 天内到期，请核对到期后的状态变化。' : '',
      ends: data?.end
        ? new Date((data.end + 28800) * 1000).toISOString().slice(0, 16).replace('T', ' ') +
          ' 北京时间'
        : '',
      free: !data || data.plan === 'free',
      create: !!data?.remaining,
      target: data?.items.find((item) => item.id === this.target)?.name ?? '',
      changed: !!data && this.order.join() !== preferences(data.items).join(),
    })
  }
  async open() {
    await this.run()
  }
  private async run(edit?: Edit) {
    if (this.closed || this.busy) return
    this.busy = true
    this.feedback = ''
    const before = this.current
    this.cancel?.()
    this.draw()
    const started = this.clock.now()
    try {
      const data = edit && before ? await this.api.update(before, edit) : await this.api.load()
      if (this.closed) return
      if (edit)
        this.feedback =
          edit.kind === 'create'
            ? '私网配置已创建。'
            : edit.kind === 'order'
              ? '保留顺序已更新。'
              : '私网配置已删除。'
      this.accept(data, started)
    } catch (e) {
      if (this.closed) return
      switch (problem(e)) {
        case 'wrong-session':
          this.close()
          this.hooks.expired()
          return
        case 'conflict':
          this.stale('私网或会员信息已变化，请重新获取配置。')
          break
        case 'duplicate':
          this.stale('已存在同名私网，请刷新后更换名称。')
          break
        case 'uncertain':
          this.stale('此次修改结果待确认，请先刷新。不会自动重复提交。')
          break
        default:
          this.stale('暂时无法核对私网配置，请稍后刷新。')
      }
    } finally {
      this.busy = false
      this.draw()
    }
  }
  private fresh() {
    const now = this.clock.now()
    return Number.isSafeInteger(now) && now >= this.start && now < this.due
  }
  private async deviceAction(data: Snapshot, action: string, key: string, id?: string) {
    this.busy = true
    this.draw()
    const started = this.clock.now()
    try {
      const outcome = id
        ? { next: await DeviceRequests.open(this.api, data, id), saved: undefined }
        : await this.devices!.act(data, action, key)
      if (this.closed) return
      if (outcome.saved) {
        this.feedback = outcome.saved.message
        this.accept(outcome.saved.data, started)
        if (!this.current) return
      } else if (!this.fresh()) {
        this.stale('配置时效已过，请刷新核对。')
        return
      }
      this.devices = outcome.next
      this.page = 'devices'
    } catch (error) {
      if (this.closed) return
      const code = problem(error)
      if (code === 'wrong-session') {
        this.close()
        this.hooks.expired()
        return
      }
      if (code === 'relay-unavailable') {
        this.stale('当前没有可用的私网节点，本次变更未受理。请稍后刷新再试。')
        return
      }
      if (action === 'choose' && code === 'unavailable' && this.devices && this.fresh()) {
        // A legacy service or offline picker must not block withdrawing a
        // visible request. The write still requires a current revision.
        this.feedback = '暂时无法核对候选设备，请刷新后重试。仍可撤回当前申请。'
        return
      }
      this.stale(
        code === 'unapproved'
          ? '当前节点与私网分区不一致，请刷新核对。'
          : code === 'conflict'
            ? '私网或设备已变化，请刷新核对。'
            : action === 'commit'
              ? '请先刷新核对申请，系统不会自动重试。'
              : '暂时无法读取设备申请，请刷新核对。',
      )
    } finally {
      this.busy = false
      this.draw()
    }
  }
  async act(token: string, action: string, key = '', form?: Record<string, unknown>) {
    if (this.closed || this.busy || !this.token || token !== this.token) return
    if (action === 'exit') {
      this.close()
      await this.hooks.exit()
      return
    }
    if (action === 'reload') {
      await this.run()
      return
    }
    const data = this.current
    if (!data) return
    if (!this.fresh()) {
      this.stale('请刷新后重新核对配置。')
      this.draw()
      return
    }
    this.feedback = ''
    const ids = sorted(data.items, this.order).map((row) => row.id)
    const index = Number(key)
    const chosen = String(index) === key && Number.isSafeInteger(index) ? ids[index] : undefined
    if (this.page === 'devices' && action !== 'back') {
      await this.deviceAction(data, action, key)
      return
    }
    if (action === 'back') {
      this.devices = undefined
      this.page = 'view'
      this.order = preferences(data.items)
      this.target = ''
    } else if (this.page === 'view') {
      if (action === 'devices' && chosen) {
        await this.deviceAction(data, action, key, chosen)
        return
      }
      if (action === 'new' && data.remaining) this.page = 'new'
      if (action === 'order' && ids.length > 1) this.page = 'order'
      if (action === 'remove' && chosen) {
        this.page = 'remove'
        this.target = chosen
      }
    } else if (this.page === 'new' && action === 'create' && form) {
      try {
        const name = networkName(form.name)
        const region = oneOf(form.region, ['mainland', 'overseas'] as const)
        check(region === 'mainland' || data.plan !== 'free')
        await this.run({ kind: 'create', name, region })
        return
      } catch {
        this.feedback = '请输入 1 至 48 个有效字符，并选择允许的分区。'
      }
    } else if (this.page === 'remove' && action === 'delete' && this.target) {
      await this.run({ kind: 'remove', id: this.target })
      return
    } else if (this.page === 'order') {
      if (action === 'reset') this.order = []
      if (action === 'save' && this.order.join() !== preferences(data.items).join()) {
        await this.run({ kind: 'order', ids: this.order.slice() })
        return
      }
      if (chosen && (action === 'up' || action === 'down')) {
        const to = index + (action === 'up' ? -1 : 1)
        if (to >= 0 && to < ids.length) {
          ids.splice(index, 1)
          ids.splice(to, 0, chosen)
          this.order = ids
        }
      }
    }
    this.draw()
  }
}
