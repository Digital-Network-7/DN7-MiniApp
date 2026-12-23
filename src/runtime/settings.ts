// The build supplies only reviewed public endpoints. No credential is compiled.
export interface Settings {
  readonly origin: string
  readonly relays: readonly string[]
}
export const settings: Settings | null = null
