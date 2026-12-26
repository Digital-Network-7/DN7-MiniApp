import { Utf8 } from './binary'
import { check } from './fault'
import type { Size } from './wire'

export interface Viewport {
  lines: string[]
  text: string
  row: number
  column: number
  cursor: boolean
}
type State = 'plain' | 'escape' | 'csi' | 'string' | 'terminator' | 'charset'
type Grid = { cells: string[][]; x: number; y: number; saved: [number, number] }

function wide(n: number) {
  return (
    (n >= 0x1100 && n <= 0x115f) ||
    (n >= 0x2e80 && n <= 0xa4cf && n !== 0x303f) ||
    (n >= 0xac00 && n <= 0xd7a3) ||
    (n >= 0xf900 && n <= 0xfaff) ||
    (n >= 0xfe10 && n <= 0xfe19) ||
    (n >= 0xfe30 && n <= 0xfe6f) ||
    (n >= 0xff01 && n <= 0xff60) ||
    (n >= 0xffe0 && n <= 0xffe6) ||
    (n >= 0x1f300 && n <= 0x1faff) ||
    (n >= 0x20000 && n <= 0x3fffd)
  )
}
function continuation(n: number) {
  return (
    (n >= 0x300 && n <= 0x36f) ||
    (n >= 0x1ab0 && n <= 0x1aff) ||
    (n >= 0x1dc0 && n <= 0x1dff) ||
    (n >= 0x20d0 && n <= 0x20ff) ||
    (n >= 0xfe00 && n <= 0xfe0f) ||
    (n >= 0x1f3fb && n <= 0x1f3ff) ||
    n === 0x200d
  )
}

// A bounded text viewport for the phone. Escape strings are discarded as they
// arrive. They can never set titles, open URLs, access a clipboard or emit input.
export class Screen {
  private decoder = new Utf8()
  private grid: Grid
  private normal: Grid | undefined
  private parser: State = 'plain'
  private params = ''
  private cursor = true
  private join = false
  readonly columns: number
  readonly rows: number

  constructor(size: Size) {
    check(Number.isInteger(size.cols) && size.cols >= 2 && size.cols <= 120)
    check(Number.isInteger(size.rows) && size.rows >= 1 && size.rows <= 60)
    this.columns = size.cols
    this.rows = size.rows
    this.grid = this.blank()
  }
  private row() {
    return Array<string>(this.columns).fill(' ')
  }
  private blank(): Grid {
    return { cells: Array.from({ length: this.rows }, () => this.row()), x: 0, y: 0, saved: [0, 0] }
  }
  snapshot(): Viewport {
    const lines = this.grid.cells.map((row) => row.join('').trimEnd())
    return {
      lines,
      text: lines.join('\n'),
      row: this.grid.y,
      column: Math.min(this.columns - 1, this.grid.x),
      cursor: this.cursor,
    }
  }
  write(chunk: Uint8Array): Viewport {
    for (const scalar of this.decoder.append(chunk)) this.step(scalar)
    return this.snapshot()
  }
  finish() {
    for (const scalar of this.decoder.finish()) this.step(scalar)
    return this.snapshot()
  }
  private line() {
    const g = this.grid
    if (g.y === this.rows - 1) {
      g.cells.shift()
      g.cells.push(this.row())
    } else g.y++
  }
  private erase(start: number, end: number) {
    const row = this.grid.cells[this.grid.y]!
    if (start > 0 && row[start] === '') row[start - 1] = ' '
    if (end < this.columns && row[end] === '') row[end] = ' '
    row.fill(' ', start, end)
  }
  private put(c: string, n: number) {
    const g = this.grid
    if (continuation(n) || this.join) {
      const row = g.cells[g.y]!
      let x = g.x - 1
      if (row[x] === '') x--
      const append = x >= 0 && row[x] !== ' ' && row[x]!.length + c.length <= 24
      if (append) row[x] += c
      this.join = append && n === 0x200d
      return
    }
    const width = wide(n) ? 2 : 1
    if (g.x + width > this.columns) {
      g.x = 0
      this.line()
    }
    this.erase(g.x, g.x + width)
    const row = g.cells[g.y]!
    row[g.x++] = c
    if (width === 2) row[g.x++] = ''
  }

  private step(c: string) {
    const n = c.codePointAt(0)!
    if (this.parser === 'string' || this.parser === 'terminator') {
      if (c === '\x07' || c === '\x9c' || (c === '\\' && this.parser === 'terminator'))
        this.parser = 'plain'
      else this.parser = c === '\x1b' ? 'terminator' : 'string'
      return
    }
    if (c === '\x1b') {
      this.parser = 'escape'
      this.join = false
      return
    }
    if (this.parser === 'charset') {
      this.parser = 'plain'
      return
    }
    const g = this.grid
    if (this.parser === 'escape') {
      this.parser = 'plain'
      if (c === '[') {
        this.params = ''
        this.parser = 'csi'
      } else if (']P^_X'.includes(c)) this.parser = 'string'
      else if ('()*+-./'.includes(c)) this.parser = 'charset'
      else if (c === '7') g.saved = [g.x, g.y]
      else if (c === '8') [g.x, g.y] = g.saved
      else if (c === 'D') this.line()
      else if (c === 'c') {
        this.normal = undefined
        this.grid = this.blank()
        this.cursor = true
      }
      return
    }
    if (this.parser === 'csi') {
      if (n >= 0x40 && n <= 0x7e) {
        this.parser = 'plain'
        if (this.params.length <= 64) this.csi(c)
      } else if (this.params.length <= 64) this.params += c
      return
    }
    if (n >= 0x80 && n <= 0x9f) {
      if (n === 0x9b) {
        this.params = ''
        this.parser = 'csi'
      }
      if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(n)) this.parser = 'string'
      return
    }
    if (n < 32 || n === 127) {
      this.join = false
      // LF and BS cancel delayed wrapping at the right margin.
      if (c === '\n' || c === '\v' || c === '\f' || c === '\b') g.x = Math.min(g.x, this.columns - 1)
      if (c === '\r') g.x = 0
      else if (c === '\n' || c === '\v' || c === '\f') this.line()
      else if (c === '\b') g.x = Math.max(0, g.x - 1)
      else if (c === '\t') g.x = Math.min(this.columns - 1, 8 * (Math.floor(g.x / 8) + 1))
      return
    }
    if (
      n === 0x61c ||
      n === 0x200e ||
      n === 0x200f ||
      (n >= 0x2028 && n <= 0x202e) ||
      (n >= 0x2066 && n <= 0x2069)
    )
      return
    this.put(c, n)
  }
  private csi(code: string) {
    const p = this.params
    if ((code === 'h' || code === 'l') && p === '?25') {
      this.cursor = code === 'h'
      return
    }
    if (p === '?1049') {
      if (code === 'h' && !this.normal) {
        this.normal = this.grid
        this.grid = this.blank()
      }
      if (code === 'l' && this.normal) {
        this.grid = this.normal
        this.normal = undefined
      }
      return
    }
    if (!/^[0-9;]*$/.test(p)) return
    const fields = p.split(';').map(Number)
    const g = this.grid
    const a = fields[0] || 1,
      b = fields[1] || 1
    const x = (value: number) => Math.max(0, Math.min(value, this.columns - 1))
    const y = (value: number) => Math.max(0, Math.min(value, this.rows - 1))
    if ('ABCDd'.includes(code)) g.x = x(g.x)
    switch (code) {
      case 'H':
      case 'f':
        g.x = x(b - 1)
        g.y = y(a - 1)
        break
      case 'A':
        g.y = y(g.y - a)
        break
      case 'B':
        g.y = y(g.y + a)
        break
      case 'C':
        g.x = x(g.x + a)
        break
      case 'D':
        g.x = x(g.x - a)
        break
      case 'G':
        g.x = x(a - 1)
        break
      case 'd':
        g.y = y(a - 1)
        break
      case 'E':
        g.y = y(g.y + a)
        g.x = 0
        break
      case 'F':
        g.y = y(g.y - a)
        g.x = 0
        break
      case 's':
        g.saved = [g.x, g.y]
        break
      case 'u':
        ;[g.x, g.y] = g.saved
        break
      case 'J':
      case 'K': {
        const mode = fields[0] ?? 0
        if (mode > 2) return
        // A full line leaves x one past the right edge until the next print.
        // Erase-to-end then has an empty range on this row, including wide cells.
        this.erase(mode === 0 ? g.x : 0, mode === 1 ? x(g.x) + 1 : this.columns)
        if (code === 'J') {
          if (mode !== 0) for (let i = 0; i < g.y; i++) g.cells[i] = this.row()
          if (mode !== 1) for (let i = g.y + 1; i < this.rows; i++) g.cells[i] = this.row()
        }
      }
    }
  }
}
