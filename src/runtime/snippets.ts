import type { Clock } from '../core/terminal'
import type { Shelf, Snippet } from '../core/snippets'
import { length } from '../core/binary'

const count = 8
const lifetime = 30_000
type Phase = 'loading' | 'ready' | 'review' | 'checking' | 'stale' | 'failed'
interface Preview extends Readonly<Pick<Snippet, 'name' | 'command'>> {
  readonly nonce: string
  readonly target: Shelf['destination']
  readonly bytes: number
}
export interface SnippetView {
  phase: Phase
  rows: readonly { id: string; name: string }[]
  page: number
  pages: number
  matches: number
  query: string
  preview: Preview | null
}

interface Options {
  clock: Clock
  load: () => Promise<Shelf>
  active: () => boolean
  nonce: () => string
  draw: (view: SnippetView | null) => void
  fill: (draft: string) => void
}

function empty(phase: Phase): SnippetView {
  return { phase, rows: [], page: 1, pages: 1, matches: 0, query: '', preview: null }
}

// The panel owns no transport and cannot send terminal input. Its only
// successful result is a local draft for a still-active terminal.
export class SnippetPanel {
  private generation = 0
  private shelf: Shelf | undefined
  private view: SnippetView | null = null
  private review: { item: Snippet; at: number; nonce: string } | undefined
  private deadline: (() => void) | undefined
  constructor(private readonly options: Options) {}

  get visible() {
    return !!this.view
  }
  private render(view: SnippetView | null) {
    this.view = view
    this.options.draw(view)
  }
  private reset() {
    this.generation++
    this.deadline?.()
    this.deadline = undefined
    this.review = undefined
    this.shelf = undefined
  }
  close() {
    if (!this.view) return
    this.reset()
    this.render(null)
  }
  private stop(phase: 'stale' | 'failed') {
    this.reset()
    this.render(empty(phase))
  }
  private current(stamp: number) {
    return stamp === this.generation && this.options.active()
  }
  async open() {
    if (
      !this.options.active() ||
      (this.visible && this.view?.phase !== 'stale' && this.view?.phase !== 'failed')
    )
      return
    this.reset()
    const stamp = this.generation
    this.render(empty('loading'))
    try {
      const shelf = await this.options.load()
      if (!this.current(stamp)) return
      this.shelf = shelf
      this.publish('', 1)
    } catch {
      if (this.current(stamp)) this.stop('failed')
    }
  }
  private publish(query: string, page: number) {
    const shelf = this.shelf
    if (!shelf || !this.options.active()) return
    const needle = query.trim().toLowerCase()
    const rows = shelf.items.filter((item) => item.name.toLowerCase().includes(needle))
    const pages = Math.max(1, Math.ceil(rows.length / count))
    page = Math.max(1, Math.min(pages, page))
    // Neither the whole command library nor stored record revisions enter
    // the native view. Only the selected full line can enter a preview.
    this.render({
      phase: 'ready',
      query,
      matches: rows.length,
      pages,
      page,
      preview: null,
      rows: rows.slice((page - 1) * count, page * count).map(({ name, id }) => ({ name, id })),
    })
  }
  search(query: string) {
    if (this.view?.phase === 'ready') this.publish(Array.from(query).slice(0, 80).join(''), 1)
  }
  move(delta: 1 | -1) {
    if (this.view?.phase === 'ready') this.publish(this.view.query, this.view.page + delta)
  }
  select(id: string) {
    const { view, shelf, options } = this
    if (
      !shelf ||
      !options.active() ||
      view?.phase !== 'ready' ||
      !view.rows.some((row) => row.id === id)
    )
      return
    const item = shelf.items.find((row) => row.id === id)
    if (!item) return
    const nonce = options.nonce()
    const at = options.clock.now()
    if (!Number.isSafeInteger(at) || at < 0) {
      this.stop('failed')
      return
    }
    const stamp = this.generation
    this.review = { item, at, nonce }
    this.deadline = options.clock.after(lifetime, () => {
      if (this.current(stamp) && this.review?.nonce === nonce) this.stop('stale')
    })
    const preview = {
      name: item.name,
      command: item.command,
      target: shelf.destination,
      nonce,
      bytes: length(item.command),
    }
    this.render({ ...empty('review'), preview })
  }
  async confirm(nonce: string) {
    const { options, view, shelf, review, generation } = this
    if (
      !shelf ||
      !review ||
      view?.phase !== 'review' ||
      nonce !== review.nonce ||
      !this.current(generation)
    )
      return
    const fresh = () => {
      const now = options.clock.now()
      return Number.isSafeInteger(now) && now >= review.at && now - review.at < lifetime
    }
    if (!fresh()) {
      this.stop('stale')
      return
    }
    this.render({ ...view, phase: 'checking' })
    try {
      const draft = await shelf.confirm(review.item)
      if (!this.current(generation)) return
      if (!fresh() || draft !== review.item.command) {
        this.stop('stale')
        return
      }
      this.close()
      if (options.active()) options.fill(draft)
    } catch {
      if (this.current(generation)) this.stop('stale')
    }
  }
}
