import type { Assertion } from '../core/account'
import { native, type Host } from './native'
import { initial, Workspace, type Update } from './workspace'
import type { Settings } from './settings'
import type { Clock } from '../core/terminal'

interface Surface {
  setData: Update
}
interface Tap {
  currentTarget: {
    dataset: { id?: string; key?: string; token?: string; action?: string; field?: string }
  }
}
interface Input {
  detail: { value: string }
}

const visible = new Set<Workspace>()
export function background() {
  for (const workspace of visible) workspace.hide()
  visible.clear()
}

export function createPage(host: Host, settings: Settings | null, clock: Clock, proof?: Assertion) {
  const pages = new WeakMap<Surface, Workspace>()
  return {
    data: initial(),
    onLoad(this: Surface) {
      const services = settings ? native(host, settings, clock) : undefined
      pages.set(
        this,
        new Workspace(services, clock, (patch, done) => this.setData(patch, done), proof),
      )
    },
    onShow(this: Surface) {
      const workspace = pages.get(this)
      if (workspace) {
        visible.add(workspace)
        return workspace.show()
      }
      return undefined
    },
    onHide(this: Surface) {
      const workspace = pages.get(this)
      if (workspace) {
        visible.delete(workspace)
        workspace.hide()
      }
    },
    onUnload(this: Surface) {
      const workspace = pages.get(this)
      if (workspace) {
        visible.delete(workspace)
        workspace.hide(true)
      }
      pages.delete(this)
    },
    manageNetworks(this: Surface) {
      return pages.get(this)?.manageNetworks()
    },
    monitorDevice(this: Surface, event: Tap) {
      return pages.get(this)?.monitorDevice(event.currentTarget.dataset.id ?? '')
    },
    monitorAction(this: Surface, event: Tap) {
      const { token, action, id } = event.currentTarget.dataset
      return pages.get(this)?.monitorAction(token ?? '', action ?? '', id ?? '')
    },
    monitorSubmit(this: Surface, event: Tap & { detail: { value: Record<string, unknown> } }) {
      return pages
        .get(this)
        ?.monitorAction(event.currentTarget.dataset.token ?? '', 'save', '', event.detail.value)
    },
    networkAction(this: Surface, event: Tap) {
      const { token, action, id } = event.currentTarget.dataset
      return pages.get(this)?.networkAction(token ?? '', action ?? '', id ?? '')
    },
    networkSubmit(this: Surface, event: Tap & { detail: { value: Record<string, unknown> } }) {
      return pages
        .get(this)
        ?.networkAction(event.currentTarget.dataset.token ?? '', 'create', '', event.detail.value)
    },
    manageAccount(this: Surface) {
      return pages.get(this)?.manageAccount()
    },
    accountAction(this: Surface, event: Tap) {
      const { token, action } = event.currentTarget.dataset
      return pages.get(this)?.accountAction(token ?? '', action ?? '')
    },
    accountSubmit(this: Surface, event: Tap & { detail: { value: Record<string, unknown> } }) {
      const { token, action } = event.currentTarget.dataset
      return pages.get(this)?.accountAction(token ?? '', action ?? '', event.detail.value)
    },
    personal(this: Surface) {
      return pages.get(this)?.personal()
    },
    closePlan(this: Surface) {
      pages.get(this)?.closePlan()
    },
    refresh(this: Surface) {
      return pages.get(this)?.refresh()
    },
    search(this: Surface, input: Input) {
      pages.get(this)?.search(input.detail.value)
    },
    clearSearch(this: Surface) {
      pages.get(this)?.search('')
    },
    favorites(this: Surface) {
      pages.get(this)?.toggle('favorite')
    },
    recent(this: Surface) {
      pages.get(this)?.toggle('recent')
    },
    next(this: Surface) {
      pages.get(this)?.move(1)
    },
    agentBatch(this: Surface, event: Tap) {
      const { token, action } = event.currentTarget.dataset
      return pages.get(this)?.agentBatch(token ?? '', action ?? '')
    },
    previous(this: Surface) {
      pages.get(this)?.move(-1)
    },
    reviewHost(this: Surface, event: Tap) {
      return pages.get(this)?.reviewHost(event.currentTarget.dataset.id ?? '')
    },
    keyAction(this: Surface, event: Tap) {
      const { token, action } = event.currentTarget.dataset
      return pages.get(this)?.keys?.act(token ?? '', action ?? '')
    },
    editHost(this: Surface, event: Tap) {
      pages.get(this)?.edit(event.currentTarget.dataset.id ?? '')
    },
    identities(this: Surface) {
      pages.get(this)?.edit()
    },
    editAction(this: Surface, event: Tap) {
      const { token, action, id } = event.currentTarget.dataset
      return pages.get(this)?.editor?.act(token ?? '', action ?? '', id ?? '')
    },
    editValue(this: Surface, event: Tap & Input) {
      const { token, field } = event.currentTarget.dataset
      pages.get(this)?.editor?.input(token ?? '', field ?? '', event.detail.value)
    },
    favorite(this: Surface, event: Tap) {
      pages.get(this)?.favorite(event.currentTarget.dataset.id ?? '')
    },
    open(this: Surface, event: Tap) {
      pages.get(this)?.open(event.currentTarget.dataset.id ?? '')
    },
    back(this: Surface) {
      pages.get(this)?.back()
    },
    showSnippets(this: Surface) {
      return pages.get(this)?.openSnippets()
    },
    hideSnippets(this: Surface) {
      pages.get(this)?.snippets?.close()
    },
    searchSnippets(this: Surface, input: Input) {
      pages.get(this)?.snippets?.search(input.detail.value)
    },
    previousSnippets(this: Surface) {
      pages.get(this)?.snippets?.move(-1)
    },
    nextSnippets(this: Surface) {
      pages.get(this)?.snippets?.move(1)
    },
    reviewSnippet(this: Surface, event: Tap) {
      pages.get(this)?.snippets?.select(event.currentTarget.dataset.id ?? '')
    },
    fillSnippet(this: Surface, event: Tap) {
      return pages.get(this)?.snippets?.confirm(event.currentTarget.dataset.id ?? '')
    },
    type(this: Surface, input: Input) {
      pages.get(this)?.draft(input.detail.value)
    },
    key(this: Surface, event: Tap) {
      pages.get(this)?.key(event.currentTarget.dataset.key ?? '')
    },
    toggleMask(this: Surface) {
      pages.get(this)?.toggleMask()
    },
    submit(this: Surface) {
      pages.get(this)?.submit()
    },
  }
}
