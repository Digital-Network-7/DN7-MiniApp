import { background } from './runtime/page'

declare function App(app: { onHide: () => void }): void
App({ onHide: background })
