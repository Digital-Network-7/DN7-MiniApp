import type { Identity } from '../core/assets'
import { check, problem } from '../core/fault'
import type { Inventory, Review } from '../core/inventory'

type Mode = 'devices' | 'identities' | 'list' | 'pick'
type Stage = 'draft' | 'review' | 'saving' | 'uncertain' | 'conflict' | 'saved'
interface Choice {
  key: string
  name: string
  detail: string
}
interface Field {
  label: string
  text: string
}
interface Form {
  name: string
  host: string
  port: string
  group: string
  tags: string
  username: string
  kind: Identity['kind']
}
export interface EditorView {
  mode: Mode
  stage: Stage
  discard: boolean
  token: string
  title: string
  info: string
  original: string
  note: string
  form: Form
  selected: string
  fields: Field[]
  choices: Choice[]
  query: string
  page: number
  pages: number
}

interface Options {
  inventory: Inventory
  nonce: () => string
  draw: (editor: EditorView) => void
  exit: () => Promise<void>
  expired: () => void
}
const perPage = 8
const blank = (): Form => ({
  name: '',
  host: '',
  port: '',
  group: '',
  tags: '',
  username: '',
  kind: 'private_key',
})
const method = (kind: Identity['kind']) => (kind === 'private_key' ? 'SSH 密钥' : '密码')
function describe(item: Readonly<Identity>) {
  return item.name + ' · ' + item.username + ' · ' + method(item.kind) + ' · ' + item.id.slice(-8)
}
function summary(review: Review, selected: string): Field[] {
  const rows = [{ label: '名称', text: review.record.name }]
  if (review.resource === 'devices') {
    const d = review.record
    rows.push(
      { label: '地址', text: d.host },
      { label: '端口', text: String(d.port) },
      { label: '分组', text: d.group || '未分组' },
      { label: '标签', text: d.tags.join('\n') || '无' },
      { label: '身份', text: selected },
    )
    if (d.identity_id) rows.push({ label: '身份编号', text: d.identity_id })
  } else {
    const i = review.record
    rows.push(
      { label: '用户名', text: i.username },
      { label: '认证方式', text: method(i.kind) },
      { label: '身份编号', text: i.id },
    )
  }
  return rows
}

// A view receives one page of choices and one bounded draft. Asset IDs for
// updates and concurrency preconditions always come from the scoped snapshot.
export class Editor {
  private live = true
  private token = ''
  private mode: Mode = 'list'
  private stage: Stage = 'draft'
  private target = ''
  private source = ''
  private form = blank()
  private selected: Readonly<Identity> | undefined
  private review: Review | undefined
  private dirty = false
  private discard = false
  private readonly oversized = new Set<string>()
  private note = ''
  private query = ''
  private page = 1
  private pages = 1
  private choices = new Map<string, Readonly<Identity>>()

  constructor(private readonly opt: Options) {}
  start(deviceId?: string) {
    if (deviceId) {
      const d = this.opt.inventory.host(deviceId)
      this.mode = 'devices'
      this.target = d.id
      const address = d.host.includes(':') ? '[' + d.host + ']' : d.host
      this.source =
        d.name + ' · ' + address + ':' + d.port + ' · ' + d.id.slice(-8) + ' · 版本 ' + d.version
      this.form = {
        ...blank(),
        name: d.name,
        host: d.host,
        port: String(d.port),
        group: d.group,
        tags: d.tags.join('\n'),
      }
      this.selected = d.identity_id ? this.opt.inventory.entry(d.identity_id) : undefined
    }
    this.paint(true)
  }
  private list() {
    const key = this.query.trim().toLowerCase()
    const matches = this.opt.inventory
      .identities()
      .filter((i) => !key || describe(i).toLowerCase().includes(key))
    this.pages = Math.max(1, Math.ceil(matches.length / perPage))
    this.page = Math.max(1, Math.min(this.pages, this.page))
    return matches.slice((this.page - 1) * perPage, this.page * perPage).map((item) => {
      const key = this.opt.nonce()
      this.choices.set(key, item)
      return {
        key,
        name: item.name,
        detail: item.username + ' · ' + method(item.kind) + ' · ' + item.id.slice(-8),
      }
    })
  }
  private paint(rotate = false) {
    if (!this.live) return
    if (rotate) this.token = this.opt.nonce()
    this.choices.clear()
    const identity = this.mode === 'identities'
    const browsing = this.mode === 'list' || this.mode === 'pick'
    const selected = this.selected ? describe(this.selected) : '未关联身份'
    const choices = browsing ? this.list() : []
    const linked = identity ? this.opt.inventory.linked(this.target) : 0
    this.opt.draw({
      title: { list: '我的身份', pick: '选择身份', devices: '编辑主机', identities: '编辑身份' }[
        this.mode
      ],
      info: identity
        ? '目前关联 ' + linked + ' 台主机。这里只修改身份信息，请勿输入密码或私钥。'
        : '编辑后原有连接许可可能失效。请核对地址和登录身份。',
      mode: this.mode,
      stage: this.stage,
      discard: this.discard,
      token: this.token,
      original: this.source,
      form: { ...this.form },
      selected,
      note: this.note,
      choices,
      query: this.query,
      page: this.page,
      pages: this.pages,
      fields: this.review ? summary(this.review, selected) : [],
    })
  }
  input(token: string, field: string, value: string) {
    if (
      !this.live ||
      token !== this.token ||
      this.discard ||
      this.stage !== 'draft' ||
      typeof value !== 'string'
    )
      return
    if (this.mode === 'list' || this.mode === 'pick') {
      if (field !== 'query') return
      this.query = value.slice(0, 80)
      this.page = 1
    } else {
      if (
        field !== 'name' &&
        !(this.mode === 'devices' && ['host', 'port', 'group', 'tags'].includes(field)) &&
        !(this.mode === 'identities' && field === 'username')
      )
        return
      this.dirty = true
      if (value.length > 2048) this.oversized.add(field)
      else {
        this.oversized.delete(field)
        this.form[field as Exclude<keyof Form, 'kind'>] = value
      }
      this.note = this.oversized.size ? '内容太长，请缩短后重试。' : ''
    }
    this.paint()
  }
  private pick(key: string) {
    const item = this.choices.get(key)
    if (!item) return
    if (this.mode === 'list') {
      this.mode = 'identities'
      this.target = item.id
      this.source = item.name + ' · ' + item.id.slice(-8) + ' · 版本 ' + item.version
      this.form = { ...blank(), name: item.name, username: item.username, kind: item.kind }
    } else {
      this.mode = 'devices'
      this.selected = item
      this.dirty = true
    }
    this.query = ''
    this.paint(true)
  }
  private preview() {
    if (this.oversized.size) return
    const f = this.form
    try {
      if (this.mode === 'devices') {
        if (!/^[1-9][0-9]{0,4}$/.test(f.port) || Number(f.port) > 65535) {
          this.note = '端口需为 1 到 65535 的十进制整数。'
          this.paint()
          return
        }
        this.review = this.opt.inventory.prepare('devices', this.target, {
          name: f.name,
          host: f.host,
          port: Number(f.port),
          group: f.group,
          tags: f.tags ? f.tags.split(/\r?\n/) : [],
          identity_id: this.selected?.id ?? null,
        })
      } else {
        check(this.mode === 'identities')
        this.review = this.opt.inventory.prepare('identities', this.target, {
          name: f.name,
          username: f.username,
          kind: f.kind,
        })
      }
      this.stage = 'review'
      this.note = ''
    } catch (error) {
      this.note =
        problem(error) === 'unchanged'
          ? '尚未修改任何内容。'
          : this.mode === 'devices'
            ? '请检查主机名称、地址和分组，标签每行一个，不能重复或留空。'
            : '请输入名称和无空白字符的用户名。'
    }
    this.paint(true)
  }
  private async submit(reconcile: boolean) {
    const change = this.review
    if (!change) return
    this.stage = 'saving'
    this.note = reconcile ? '正在核对最新版本…' : '正在提交本次修改…'
    this.paint(true)
    if (!this.live) return
    try {
      if (reconcile) await this.opt.inventory.reconcile()
      else await this.opt.inventory.commit(change)
      if (!this.live) return
      this.stage = 'saved'
      this.note = reconcile ? '当前内容与预期版本一致。' : '已保存，返回后重新核对设备及连接许可。'
      this.dirty = false
      this.form = blank()
    } catch (error) {
      if (!this.live) return
      const reason = problem(error)
      if (reason === 'wrong-session') {
        this.opt.expired()
        return
      }
      if (reason === 'conflict') {
        this.stage = 'conflict'
        this.note = '主机或身份已经变化。以下是本次草稿，请核对最新记录后再编辑。'
      } else if (reason === 'uncertain') {
        this.stage = 'uncertain'
        this.note = '保存结果尚未确认。核对只读取当前内容，不会重复提交。'
      } else {
        this.stage = 'draft'
        this.review = undefined
        this.note =
          reason === 'invalid' ? '未通过服务端校验，请检查并修改。' : '暂时无法提交，草稿已保留。'
      }
    }
    this.paint(true)
  }
  async act(token: string, action: string, key: string) {
    if (!this.live || token !== this.token || this.stage === 'saving') return
    if (this.discard) {
      if (action === 'discard') return this.opt.exit()
      if (action === 'resume') {
        this.discard = false
        this.paint(true)
      }
      return
    }
    if (action === 'back') {
      if (this.mode === 'pick') {
        this.mode = 'devices'
        this.query = ''
        this.paint(true)
        return
      }
      if (!this.dirty) return this.opt.exit()
      this.discard = true
      this.paint(true)
      return
    }
    if (this.mode === 'list' || this.mode === 'pick') {
      if (action === 'choose') {
        this.pick(key)
        return
      }
      if (action === 'next' || action === 'previous') {
        this.page += action === 'next' ? 1 : -1
        this.paint(true)
      }
      return
    }
    if (this.stage === 'review' && action === 'save') return this.submit(false)
    if (this.stage === 'uncertain' && action === 'check') return this.submit(true)
    if (this.stage === 'review' && action === 'revise') {
      this.stage = 'draft'
      this.review = undefined
      this.paint(true)
      return
    }
    if (this.stage !== 'draft') return
    if (action === 'preview') {
      this.preview()
      return
    }
    if (this.mode === 'devices' && action === 'pick') {
      this.mode = 'pick'
      this.query = ''
      this.page = 1
    } else if (this.mode === 'devices' && action === 'unlink') {
      this.selected = undefined
      this.dirty = true
    } else if (this.mode === 'identities' && (action === 'password' || action === 'private_key')) {
      this.form.kind = action
      this.dirty = true
    } else return
    this.paint(true)
  }
  close() {
    this.live = false
    this.choices.clear()
    this.review = undefined
    this.form = blank()
    this.source = this.target = this.query = ''
    this.selected = undefined
    this.opt.inventory.close()
  }
}
