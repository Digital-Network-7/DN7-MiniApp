import type { Candidate, List } from '../core/network-requests'
import type { NetworkControl, Snapshot } from '../core/networks'
import { check } from '../core/fault'

const delivery = {
  pending: '等待节点回执',
  acknowledged: '节点已确认通知',
  unassigned: '等待同区节点',
}
type Target = { item: Candidate; requested: boolean }
export interface DeviceView {
  name: string
  frozen: boolean
  mode: 'list' | 'choose' | 'confirm'
  more: boolean
  rows: { key: string; name: string; detail: string; status: string }[]
  selected: string
  adding: boolean
}

// Keep identifiers and page cursors out of the render tree. Each UI token
// names exactly one ordered set of options, including confirmation dialogs.
export class DeviceRequests {
  private choices: Candidate[] | undefined
  private selection: Target | undefined

  constructor(
    private readonly api: NetworkControl,
    private readonly list: List,
  ) {}

  static async open(api: NetworkControl, data: Snapshot, id: string, after = '') {
    return new DeviceRequests(api, await api.requests.read(data, id, after))
  }

  view(data: Snapshot): DeviceView {
    const network = data.items.find((row) => row.id === this.list.id)
    check(network && data.revision === this.list.revision, 'conflict')
    const item = this.selection?.item
    const source = this.choices ?? this.list.items
    const mode = item ? 'confirm' : this.choices ? 'choose' : 'list'
    return {
      name: network.name,
      frozen: network.state !== 'eligible',
      mode,
      more: !!this.list.next,
      rows: item
        ? []
        : source.map((row, index) => ({
            key: String(index),
            name: row.name.trim() || '未命名设备',
            detail: 'Agent · ' + row.agent.slice(0, 8),
            status: this.choices ? '待命已确认' : delivery[this.list.items[index]!.delivery],
          })),
      selected: item ? (item.name.trim() || '未命名设备') + ' · ' + item.agent.slice(0, 8) : '',
      adding: this.selection?.requested ?? false,
    }
  }

  async act(
    data: Snapshot,
    action: string,
    key: string,
  ): Promise<{
    next: DeviceRequests
    saved?: { revision: number; message: string; data: Snapshot }
  }> {
    const same = { next: this }
    if (action === 'cancel') {
      this.selection = undefined
      return same
    }
    if (this.selection) {
      if (action !== 'commit') return same
      const { item, requested } = this.selection
      this.selection = undefined
      const revision = await this.api.requests.change(data, this.list, item, requested)
      const fresh = await this.api.load()
      check(fresh.revision === revision, 'conflict')
      const next = await DeviceRequests.open(this.api, fresh, this.list.id)
      const message = !requested
        ? '已撤回申请。'
        : revision === data.revision
          ? '该申请已存在。'
          : '申请已记录。'
      return { next, saved: { revision, message, data: fresh } }
    }
    if (action === 'list') {
      this.choices = undefined
      return same
    }
    if (!this.choices) {
      if (action === 'choose' && !this.view(data).frozen) {
        this.choices = await this.api.requests.candidates(data, this.list)
        return same
      }
      if (action === 'next' && this.list.next) {
        return { next: await DeviceRequests.open(this.api, data, this.list.id, this.list.next) }
      }
      if (action === 'refresh') {
        return { next: await DeviceRequests.open(this.api, data, this.list.id) }
      }
    }
    const index = Number(key)
    if (Number.isSafeInteger(index) && String(index) === key && index >= 0) {
      const item = (this.choices ?? this.list.items)[index]
      if (item && action === (this.choices ? 'request' : 'withdraw'))
        this.selection = { item, requested: !!this.choices }
    }
    return same
  }
}
