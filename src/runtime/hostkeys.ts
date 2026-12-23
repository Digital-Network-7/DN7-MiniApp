import { problem } from '../core/fault'
import type { HostKeys, Review, Target } from '../core/hostkeys'

type Phase =
  | 'loading'
  | 'ready'
  | 'review'
  | 'saving'
  | 'saved'
  | 'missing'
  | 'conflict'
  | 'uncertain'
  | 'failed'

interface Profile {
  title: string
  address: string
  fingerprint: string
  algorithm: string
  device: string
  identity: string
}

export interface KeyView {
  phase: Phase
  token: string
  name: string
  identity: string
  status: string
  note: string
  version: string
  withdraw: boolean
  profiles: Profile[]
}

interface Options {
  control: HostKeys
  nonce: () => string
  draw: (view: KeyView) => void
  exit: () => Promise<void>
  expired: () => void
}
const states = {
  pending: '待确认',
  changed: '主机信息已变化',
  trusted: '已信任',
  revoked: '已撤销',
}

function profile(title: string, value: Target): Profile {
  const host = value.host.includes(':') ? '[' + value.host + ']' : value.host
  return {
    title,
    address: host + ':' + value.port,
    algorithm: value.algorithm,
    fingerprint: value.fingerprint,
    device: value.device_id + ' · v' + value.device_version,
    identity: value.identity_id + ' · v' + value.identity_version,
  }
}

function message(phase: Phase, value: Review | undefined) {
  switch (phase) {
    case 'loading':
      return '正在读取主机密钥记录…'
    case 'saving':
      return '正在提交决定，请稍候。'
    case 'missing':
      return '当前没有可复核的记录。连接仍需服务器单独授权。'
    case 'failed':
      return '暂时无法核验这台主机的记录。请重新读取，或返回设备列表刷新。'
    case 'conflict':
      return '复核记录或关联资产已变化。请重新读取并核对完整信息，若仍有冲突，请返回设备列表刷新。'
    case 'uncertain':
      return '提交结果未知。请重新读取当前记录，核实后再决定下一步。'
    case 'saved':
      return value?.state === 'trusted'
        ? '已确认。返回设备列表后可单独申请连接。'
        : '已撤销。已写入的文件无法通过撤销恢复，请另行核查进行中的任务。'
    case 'ready':
    case 'review':
      if (value?.state === 'trusted') return '撤销会使相关终端和文件授权失效，无法撤回已写入的内容。'
      return '指纹由运维人员提供。请通过独立的可信渠道逐字核对完整指纹、主机与身份。若不一致，请停止并联系运维人员。'
  }
}

// Only the selected immutable record can become a decision. Every state change
// rotates the event token before rendering, including the first submit tap.
export class KeyPanel {
  private live = true
  private phase: Phase = 'loading'
  private token = ''
  private value: Review | undefined

  constructor(private readonly options: Options) {}

  private show(phase: Phase) {
    if (!this.live) return
    this.phase = phase
    this.token = this.options.nonce()
    const current = this.value
    const profiles = []
    if (current) {
      profiles.push(profile('当前记录', current.target))
      if (current.previous) profiles.push(profile('上次已接受的记录', current.previous))
    }
    this.options.draw({
      phase,
      token: this.token,
      name: this.options.control.device.name,
      identity: this.options.control.device.identity,
      status: current ? states[current.state] : '',
      note: message(phase, current),
      version: current ? String(current.version) : '',
      withdraw: current?.state === 'trusted',
      profiles,
    })
  }

  private failed(error: unknown) {
    if (!this.live) return
    this.value = undefined
    const reason = problem(error)
    if (reason === 'wrong-session') this.options.expired()
    else this.show(reason === 'uncertain' || reason === 'conflict' ? reason : 'failed')
  }

  async start() {
    if (!this.live || this.phase === 'saving') return
    this.value = undefined
    this.show('loading')
    try {
      const record = await this.options.control.read()
      if (!this.live) return
      this.value = record ?? undefined
      this.show(record ? 'ready' : 'missing')
    } catch (error) {
      this.failed(error)
    }
  }

  async act(token: string, action: string) {
    if (!this.live || token !== this.token || this.phase === 'saving') return
    if (action === 'back') return this.options.exit()
    if (this.phase === 'loading') return
    if (action === 'read') return this.start()
    const current = this.value
    if (!current) return
    if (action === 'review' && this.phase === 'ready') return this.show('review')
    if (this.phase !== 'review') return
    if (action === 'cancel') return this.show('ready')
    const decision = current.state === 'trusted' ? 'revoke' : 'confirm'
    if (action !== decision) return
    this.show('saving')
    try {
      const saved = await this.options.control.decide(current, decision)
      if (!this.live) return
      this.value = saved
      this.show('saved')
    } catch (error) {
      this.failed(error)
    }
  }

  close() {
    if (!this.live) return
    this.live = false
    this.token = ''
    this.value = undefined
    this.options.control.close()
  }
}
