import { Enrollment, type Assertion } from '../core/account'
import { AccountPanel, type AccountView } from './account'
import { NetworkPanel, type NetworkView } from './networks'
import { MonitorPanel, type MonitorView } from './monitor'
import { Library, type Row } from '../core/assets'
import { control, shortcut } from '../core/binary'
import { problem } from '../core/fault'
import { present, type PlanView } from '../core/membership'
import { Screen, type Viewport } from '../core/screen'
import { Server } from '../core/server'
import { Terminal, type Clock, type Phase } from '../core/terminal'
import { Editor, type EditorView } from './editor'
import { KeyPanel, type KeyView } from './hostkeys'
import type { Services } from './native'
import { SnippetPanel, type SnippetView } from './snippets'

const dimensions = { cols: 42, rows: 22 }
const PAGE = 18
export type Filter = 'all' | 'favorite' | 'recent'
export interface View {
  stage: 'offline' | 'loading' | 'ready' | 'expired' | 'failed'
  personal: 'closed' | 'loading' | 'ready' | 'failed' | 'stale'
  plan: PlanView | null
  accountPanel: AccountView | null
  monitorPanel: MonitorView | null
  networkPanel: NetworkView | null
  canEnroll: boolean
  canManageName: boolean
  snippets: SnippetView | null
  editor: EditorView | null
  keys: KeyView | null
  agentSnapshot: boolean
  agentPage: { token: string; first: boolean; next: boolean } | null
  rows: Row[]
  total: number
  matches: number
  query: string
  filter: Filter
  page: number
  pages: number
  terminal: boolean
  name: string
  status: string
  input: boolean
  ctrl: boolean
  masked: boolean
  draft: string
  feedback: string
  display: Viewport
}
export type Update = (patch: Partial<View>, presented?: () => void) => void
function blank() {
  return { lines: [], text: '', row: 0, column: 0, cursor: false }
}
function emptyTerminal() {
  return {
    terminal: false,
    snippets: null,
    name: '',
    status: '',
    input: false,
    ctrl: false,
    masked: true,
    draft: '',
    feedback: '',
    display: blank(),
  }
}
export function initial(): View {
  return {
    stage: 'offline',
    personal: 'closed',
    plan: null,
    accountPanel: null,
    monitorPanel: null,
    networkPanel: null,
    canEnroll: false,
    canManageName: false,
    editor: null,
    keys: null,
    agentSnapshot: false,
    agentPage: null,
    rows: [],
    query: '',
    filter: 'all',
    total: 0,
    matches: 0,
    page: 1,
    pages: 1,
    ...emptyTerminal(),
  }
}

function label(state: Phase) {
  switch (state.kind) {
    case 'idle':
      return '准备连接'
    case 'authorizing':
      return '正在申请授权'
    case 'connecting':
      return '正在连接 Relay'
    case 'attaching':
      return '正在建立终端'
    case 'active':
      return '已连接'
    case 'closing':
      return '处理剩余输出'
    case 'closed':
      if (state.reason === 'revoked') return '访问已撤销'
      if (state.reason === 'exit')
        return state.exitCode === undefined ? '终端已退出' : '终端退出码 ' + state.exitCode
      return '连接已关闭'
    case 'failed':
      switch (state.issue) {
        case 'uncertain':
          return '申请结果待确认，请先检查会话状态'
        case 'overloaded':
        case 'terminal.slow_consumer':
          return '终端数据积压或处理超时，已断开。请先核对远端状态。'
        case 'ssh.host_key_unknown':
        case 'ssh.host_key_changed':
          return '请先核实主机指纹'
        case 'denied':
        case 'auth.invalid_grant':
        case 'expired':
          return '授权失效或未获许可'
        case 'unapproved':
          return 'Relay 地址未获批准'
        case 'interrupted':
          return '连接中断，未重发输入'
        default:
          return '无法建立或继续本次连接'
      }
  }
}

// Page data contains only the bounded visible window. No authority, request,
// cookie or credential is copied into the native view model.
export class Workspace {
  private readonly server: Server | undefined
  private readonly library = new Library()
  private owner = ''
  private planVisible = false
  private planVersion = 0
  private planDeadline: (() => void) | undefined
  private version = 0
  private shown = false
  private active: Terminal | undefined
  private panel: SnippetPanel | undefined
  private editing: Editor | undefined
  private reviews: KeyPanel | undefined
  private account: AccountPanel | undefined
  private networks: NetworkPanel | undefined
  private monitor: MonitorPanel | undefined
  private canEnroll = false
  private canManageName = false
  private get selecting() {
    return this.editing || this.reviews || this.account || this.networks || this.monitor
  }
  private selectionNonce = 0
  private agentWindow: { after: string; next: string; token: string } | undefined
  private query = ''
  private filter: Filter = 'all'
  private page = 1
  private masked = true
  private typed = ''
  private invalidDraft = false
  private ctrl = false

  constructor(
    private readonly services: Services | undefined,
    private readonly clock: Clock,
    private readonly update: Update,
    private readonly prove?: Assertion,
  ) {
    if (services)
      this.server = new Server(services.http, services.permits, services.id, () => this.expire())
  }
  async show() {
    if (this.shown) return
    this.shown = true
    await this.refresh()
  }
  async agentBatch(token: string, action: string) {
    const current = this.agentWindow
    if (!this.owner || !current || token !== current.token || this.planVisible) return
    if (action === 'first' && current.after) await this.refresh('')
    else if (action === 'next' && current.next) await this.refresh(current.next)
  }
  async refresh(after = this.agentWindow?.after ?? '') {
    if (!this.shown || this.active || this.selecting) return
    if (!this.server) {
      this.update(initial())
      return
    }
    this.cancelPlan()
    const generation = ++this.version
    const navigating = !!this.agentWindow
    this.agentWindow = undefined
    this.canEnroll = false
    this.canManageName = false
    this.owner = ''
    this.query = ''
    this.filter = 'all'
    this.page = 1
    this.update({ ...initial(), stage: 'loading' })
    try {
      const catalog = await this.server.load(after, navigating)
      if (generation !== this.version) return
      this.library.update(catalog)
      if (after || catalog.agentNext)
        this.agentWindow = {
          after,
          next: catalog.agentNext ?? '',
          token: String(++this.selectionNonce),
        }
      this.owner = catalog.account.id
      this.canManageName = catalog.account.email.endsWith('@dn7.cn')
      this.update({
        stage: 'ready',
        canManageName: this.canManageName,
        total: catalog.devices.length + catalog.agents.length,
        agentPage: this.agentWindow
          ? { token: this.agentWindow.token, first: !!after, next: !!this.agentWindow.next }
          : null,
      })
      this.publish()
    } catch (error) {
      if (generation !== this.version) return
      this.clear()
      this.canEnroll = problem(error) === 'wrong-session' && Boolean(this.prove)
      this.update({
        ...initial(),
        canEnroll: this.canEnroll,
        stage: problem(error) === 'wrong-session' ? 'expired' : 'failed',
      })
    }
  }
  async monitorDevice(id: string) {
    if (
      !this.shown ||
      !this.owner ||
      this.active ||
      this.selecting ||
      !this.server ||
      this.planVisible
    )
      return
    const visible = this.library
      .list(this.query, this.filter)
      .slice((this.page - 1) * PAGE, this.page * PAGE)
    if (!visible.some((item) => item.kind === 'agent' && item.id === id)) return
    const panel: MonitorPanel = new MonitorPanel(this.server.monitoring(id), this.clock, {
      nonce: () => String(++this.selectionNonce),
      draw: (monitorPanel) => {
        if (this.monitor === panel) this.update({ monitorPanel })
      },
      exit: async () => {
        if (this.monitor !== panel) return
        this.monitor = undefined
        this.update({ monitorPanel: null })
        await this.refresh()
      },
      expired: () => this.expire(),
    })
    this.monitor = panel
    await panel.open()
  }
  monitorAction(token: string, action: string, id: string, fields?: Record<string, unknown>) {
    return this.monitor?.action(token, action, id, fields)
  }
  async manageNetworks() {
    if (
      !this.shown ||
      !this.owner ||
      this.active ||
      this.selecting ||
      !this.server ||
      this.planVisible
    )
      return
    const panel: NetworkPanel = new NetworkPanel(this.server.networks(), this.clock, {
      nonce: () => String(++this.selectionNonce),
      draw: (networkPanel) => {
        if (this.networks === panel) this.update({ networkPanel })
      },
      exit: async () => {
        if (this.networks !== panel) return
        this.networks = undefined
        this.update({ networkPanel: null })
        await this.refresh()
      },
      expired: () => this.expire(),
    })
    this.networks = panel
    await panel.open()
  }
  networkAction(token: string, action: string, key: string, fields?: Record<string, unknown>) {
    return this.networks?.act(token, action, key, fields)
  }
  async manageAccount() {
    if (!this.shown || this.selecting || this.active || !this.server || !this.services) return
    const authorized = this.owner && this.planVisible && this.canManageName
    if (!authorized && !(!this.owner && this.canEnroll && this.prove)) return
    this.closePlan()
    const api = authorized
      ? this.server.names()
      : new Enrollment(this.services.http, this.prove!, this.clock)
    const panel: AccountPanel = new AccountPanel(api, this.clock, {
      nonce: () => String(++this.selectionNonce),
      draw: (accountPanel) => {
        if (this.account === panel) this.update({ accountPanel })
      },
      exit: async () => {
        if (this.account !== panel) return
        this.account = undefined
        this.update({ accountPanel: null })
        await this.refresh()
      },
      expired: () => this.expire(),
    })
    this.account = panel
    await panel.open()
  }
  accountAction(token: string, action: string, fields?: Record<string, unknown>) {
    return this.account?.act(token, action, fields)
  }
  private cancelPlan() {
    this.planVersion++
    this.planVisible = false
    this.planDeadline?.()
    this.planDeadline = undefined
  }
  closePlan() {
    if (!this.planVisible) return
    this.cancelPlan()
    this.update({ personal: 'closed', plan: null })
  }
  async personal() {
    if (!this.shown || !this.owner || this.active || this.selecting || !this.server) return
    this.cancelPlan()
    this.planVisible = true
    const request = this.planVersion
    this.update({ personal: 'loading', plan: null })
    try {
      const data = await this.server.membership()
      if (this.planVersion !== request) return
      // End stale snapshots at the earliest entitlement or billing boundary.
      // Refreshing the comparison is explicit and never starts a subscription.
      const now = this.clock.now()
      const until = Math.min(
        now + 300_000,
        (data.end ?? Infinity) * 1000,
        (data.window?.end ?? Infinity) * 1000,
      )
      const elapsed = () => {
        if (this.planVersion === request) this.update({ personal: 'stale', plan: null })
      }
      if (!Number.isFinite(now) || until <= now) {
        elapsed()
        return
      }
      this.planDeadline = this.clock.after(until - now, elapsed)
      this.update({ personal: 'ready', plan: present(data) })
    } catch (error) {
      if (this.planVersion !== request) return
      if (problem(error) === 'wrong-session') {
        this.expire()
        return
      }
      this.update({ personal: 'failed', plan: null })
    }
  }

  private resumeSelection() {
    const account = this.owner,
      query = this.query,
      filter = this.filter,
      page = this.page
    return async () => {
      const next = this.version + 1
      await this.refresh()
      if (this.version !== next || this.owner !== account || this.selecting || this.active) return
      this.query = query
      this.filter = filter
      this.page = page
      this.publish()
    }
  }

  get keys() {
    return this.reviews
  }

  async reviewHost(id: string) {
    if (
      !this.shown ||
      !this.owner ||
      this.active ||
      this.planVisible ||
      this.selecting ||
      !this.server
    )
      return
    const offset = (this.page - 1) * PAGE
    const rows = this.library.list(this.query, this.filter).slice(offset, offset + PAGE)
    if (!rows.some((item) => item.kind === 'ssh' && item.id === id && item.reviewable)) return
    const resume = this.resumeSelection()
    try {
      const panel: KeyPanel = new KeyPanel({
        control: this.server.hostKeys(id),
        nonce: () => String(++this.selectionNonce),
        draw: (keys) => this.update({ keys }),
        expired: () => this.expire(),
        exit: async () => {
          if (this.reviews !== panel) return
          this.reviews = undefined
          panel.close()
          await resume()
        },
      })
      this.reviews = panel
      await panel.start()
    } catch {
      this.clear()
      this.update({ ...initial(), stage: 'failed' })
    }
  }

  get editor() {
    return this.editing
  }
  edit(id?: string) {
    if (
      !this.shown ||
      !this.owner ||
      this.active ||
      this.planVisible ||
      this.selecting ||
      !this.server
    )
      return
    if (id !== undefined) {
      const offset = (this.page - 1) * PAGE
      const rows = this.library.list(this.query, this.filter).slice(offset, offset + PAGE)
      if (!rows.some((item) => item.kind === 'ssh' && item.id === id)) return
    }
    const resume = this.resumeSelection()
    try {
      const editor: Editor = new Editor({
        inventory: this.server.inventory(),
        nonce: () => String(++this.selectionNonce),
        draw: (editor) => this.update({ editor }),
        expired: () => this.expire(),
        exit: async () => {
          if (this.editing !== editor) return
          this.editing = undefined
          editor.close()
          await resume()
        },
      })
      this.editing = editor
      editor.start(id)
    } catch {
      this.clear()
      this.update({ ...initial(), stage: 'failed' })
    }
  }

  private expire() {
    if (!this.shown) return
    this.clear()
    this.canEnroll = Boolean(this.prove)
    this.update({ ...initial(), canEnroll: this.canEnroll, stage: 'expired' })
  }
  private stop() {
    const active = this.active
    this.active = undefined
    this.panel?.close()
    this.panel = undefined
    this.masked = true
    this.invalidDraft = false
    this.typed = ''
    this.ctrl = false
    active?.close()
  }
  private clear() {
    this.version++
    this.cancelPlan()
    this.monitor?.close()
    this.monitor = undefined
    this.networks?.close()
    this.networks = undefined
    this.account?.close()
    this.account = undefined
    this.canManageName = this.canEnroll = false
    this.reviews?.close()
    this.reviews = undefined
    this.editing?.close()
    this.editing = undefined
    this.stop()
    this.services?.release()
    this.server?.clear()
    this.library.reset()
    this.agentWindow = undefined
    this.owner = ''
  }
  hide(unload = false) {
    if (!this.shown) return
    this.shown = false
    this.clear()
    if (!unload) this.update(initial())
  }
  private publish() {
    if (!this.owner || this.active || this.selecting) return
    const rows = this.library.list(this.query, this.filter)
    const pages = Math.max(1, Math.ceil(rows.length / PAGE))
    this.page = Math.min(pages, Math.max(1, this.page))
    const visible = rows.slice((this.page - 1) * PAGE, this.page * PAGE)
    this.update({
      query: this.query,
      filter: this.filter,
      page: this.page,
      pages,
      matches: rows.length,
      rows: visible,
      agentSnapshot: visible.some((row) => row.kind === 'agent'),
    })
  }
  search(value: string) {
    this.query = value.slice(0, 80)
    this.page = 1
    this.publish()
  }
  toggle(filter: 'favorite' | 'recent') {
    this.filter = this.filter === filter ? 'all' : filter
    this.page = 1
    this.publish()
  }
  move(step: -1 | 1) {
    this.page += step
    this.publish()
  }
  favorite(id: string) {
    if (
      !this.owner ||
      this.active ||
      this.selecting ||
      !this.library.list().some((row) => row.id === id)
    )
      return
    this.library.favorite(this.owner, id)
    this.publish()
  }
  open(id: string) {
    const services = this.services
    if (
      !this.shown ||
      !this.owner ||
      this.active ||
      this.planVisible ||
      this.selecting ||
      !services ||
      !this.server
    )
      return
    const host = this.library.list().find((row) => row.id === id && row.available)
    if (!host) return
    const screen = new Screen(dimensions)
    const generation = this.version
    const current = () => generation === this.version && this.active === terminal
    const terminal: Terminal = new Terminal({
      initial: dimensions,
      clock: this.clock,
      id: services.id,
      authority: this.server.authority(id),
      open: (url) => services.open(url),
      present: (data) =>
        new Promise<void>((resolve) => {
          if (!current()) {
            resolve()
            return
          }
          this.update({ display: screen.write(data) }, resolve)
        }),
      changed: (phase) => {
        if (!current()) return
        const input = phase.kind === 'active'
        if (input) this.library.connected(this.owner, id)
        const patch: Partial<View> = { input, status: label(phase) }
        if (phase.kind === 'failed' || phase.kind === 'closed' || phase.kind === 'closing') {
          this.panel?.close()
          patch.snippets = null
          this.typed = ''
          this.ctrl = false
          this.invalidDraft = false
          this.masked = true
          patch.draft = ''
          patch.ctrl = false
          patch.masked = true
          patch.feedback = ''
        }
        if (phase.kind === 'failed' || phase.kind === 'closed') {
          patch.display =
            phase.kind === 'closed' && phase.reason === 'exit'
              ? { ...screen.finish(), cursor: false }
              : blank()
        }
        this.update(patch)
      },
    })
    this.active = terminal
    const server = this.server
    this.panel = new SnippetPanel({
      clock: this.clock,
      load: () => server.snippets(id),
      active: () => this.shown && current() && terminal.state().kind === 'active',
      nonce: () => String(++this.selectionNonce),
      draw: (snippets) => {
        if (current()) this.update({ snippets })
      },
      fill: (value) => {
        if (!current() || this.panel?.visible || this.typed || this.ctrl) return
        // Only the reviewed replacement clears a rejected paste. Opening or
        // dismissing the picker alone must never enable an empty submission.
        this.invalidDraft = false
        this.typed = value
        this.update({ draft: value, feedback: '已填入，尚未发送。点发送会同时发送回车。' })
      },
    })
    this.update({ ...emptyTerminal(), terminal: true, name: host.name })
    if (current()) void terminal.start()
  }
  back() {
    if (!this.active) return
    this.stop()
    this.update(emptyTerminal())
    this.publish()
  }
  get snippets() {
    return this.panel
  }
  openSnippets() {
    if (this.active?.state().kind !== 'active') return
    if (this.typed || this.ctrl) {
      this.update({ feedback: '请先清空输入框并取消 Ctrl，再打开快捷指令。' })
      return
    }
    this.update({ feedback: '' })
    return this.panel?.open()
  }
  draft(value: string) {
    if (this.panel?.visible || this.active?.state().kind !== 'active') return
    // A pasted second line or embedded control byte must never become an
    // additional command. Only dedicated keys may emit control sequences.
    this.invalidDraft = value.length > 4096 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
    this.typed = this.invalidDraft ? '' : value
    this.update({
      draft: this.typed,
      feedback: this.invalidDraft ? '仅可输入单行文本，控制字符请使用快捷键' : '',
    })
  }
  private input(key?: string) {
    if (this.panel?.visible || this.active?.state().kind !== 'active') return
    if (this.invalidDraft && key === undefined) return
    try {
      const value =
        key === undefined ? (this.ctrl ? control(this.typed) : this.typed + '\r') : shortcut(key)
      this.active.input(value)
      if (key === undefined) this.typed = ''
      this.ctrl = false
      this.update({ ctrl: false, draft: this.typed, feedback: '' })
    } catch (error) {
      if (problem(error) === 'overloaded') {
        this.update({ feedback: '输入过多或过快，本次未发送。请稍候核对远端和输入内容。' })
      } else {
        this.update({
          feedback: this.ctrl
            ? 'Ctrl 仅接受单个英文字母或控制字符'
            : '本次输入未发送，请检查输入或稍后重试',
        })
      }
    }
  }
  key(name: string) {
    if (this.panel?.visible || this.active?.state().kind !== 'active') return
    if (name === 'ctrl') {
      this.ctrl = !this.ctrl
      this.update({ ctrl: this.ctrl })
      return
    }
    this.input(name)
  }
  toggleMask() {
    if (!this.panel?.visible && this.active?.state().kind === 'active') {
      this.masked = !this.masked
      this.update({ masked: this.masked })
    }
  }
  submit() {
    this.input()
  }
}
