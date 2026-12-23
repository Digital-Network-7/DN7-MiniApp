import { createPage } from '../../runtime/page'
import type { Host } from '../../runtime/native'
import { settings } from '../../runtime/settings'
import { clock } from '../../runtime/timers'

declare const wx: Host
declare function Page(spec: ReturnType<typeof createPage>): void

Page(createPage(wx, settings, clock))
