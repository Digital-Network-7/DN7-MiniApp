import { length } from './binary'
import { check } from './fault'
import { integer, shape, text, uuid } from './json'

export const MAX_SNIPPETS = 500
export const MAX_BYTES = 2048

// An engine missing the Unicode property tables must disable this action,
// without making the rest of the app dependent on those tables at import.
function forbidden() {
  try {
    return new RegExp('[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]', 'u')
  } catch {
    return undefined
  }
}
const hidden = forbidden()

export function snippet(value: unknown) {
  const input = shape(value, ['id', 'version', 'name', 'command'])
  const name = text(input.name, 80)
  const command = text(input.command, MAX_BYTES)
  check(hidden, 'unavailable')
  check(!hidden.test(name) && !hidden.test(command))
  check(name === name.trim() && command.trim().length > 0 && length(command) <= MAX_BYTES)
  // Preserve every original character, including intentional outer spaces.
  return Object.freeze({ id: uuid(input.id), version: integer(input.version, 1), name, command })
}

export type Snippet = ReturnType<typeof snippet>
export interface Shelf {
  readonly destination: {
    readonly device: string
    readonly address: string
    readonly identity: string
  }
  readonly items: readonly Snippet[]
  confirm(item: Snippet): Promise<string>
}
