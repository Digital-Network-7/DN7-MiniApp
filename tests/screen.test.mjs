import test from 'node:test'
import assert from 'node:assert/strict'
import screen from '../dist/core/screen.js'

const { Screen } = screen
const size = { cols: 8, rows: 3 }
const write = (view, text) => view.write(Buffer.from(text))

test('screen consumes split UTF-8, multi-column text, modifiers and controls across frames', () => {
  const view = new Screen(size)
  const text = 'e\u0301中🧑🏽\u200d💻z'
  for (const octet of Buffer.from(text)) view.write(Uint8Array.of(octet))
  assert.deepEqual(view.snapshot(), {
    lines: [text, '', ''],
    text: text + '\n\n',
    column: 6,
    row: 0,
    cursor: true,
  })
  assert.equal(write(view, '\bA\rZ').lines[0], 'Z中🧑🏽\u200d💻A')
  assert.equal(write(view, '\x1b[3G!').lines[0], 'Z !🧑🏽\u200d💻A')
  assert.equal(write(view, '\x1bcA中B\x1b[2G*').lines[0], 'A* B')
  view.write(Uint8Array.of(0xf0, 0x9f))
  assert.equal(view.finish().lines[0], 'A*�B')
})

test('cursor and erase operations are bounded and handle wrapping, tabs, scroll and saved state', () => {
  const view = new Screen(size)
  assert.deepEqual(write(view, '1234567中').lines, ['1234567', '中', ''])
  assert.deepEqual(write(view, '\r\nthird\r\nfourth').lines, ['中', 'third', 'fourth'])
  assert.equal(write(view, '\x1b[2;3H\x1b[K').lines[1], 'th')
  assert.equal(write(view, '\x1b[1K').lines[1], '')
  assert.deepEqual(write(view, '\x1b[1J').lines, ['', '', 'fourth'])
  assert.deepEqual(write(view, '\x1b[s\x1b[999;999HX\x1b[uZ').lines, ['', '  Z', 'fourth X'])
  assert.deepEqual(write(view, '\x1b[2J\x1b[HF\tA').lines, ['F      A', '', ''])
  assert.equal(write(view, '\x1b[?25l').cursor, false)
  assert.equal(write(view, '\x1bc').cursor, true)
})

test('right-margin control movement, unanchored joiners and line separators stay within the declared grid', () => {
  const view = new Screen(size)
  assert.deepEqual(write(view, '12345678\nA').lines, ['12345678', '       A', ''])
  assert.equal(write(view, '\x1bc12345678\b!').lines[0], '123456!8')
  assert.equal(write(view, '\x1bc12345678\x1b[D?').lines[0], '123456?8')
  assert.equal(write(view, '\x1bc\u200dA\u2028B\u200fC').text, 'ABC\n\n')
})

test('alternate screen state is isolated, and unsupported escape strings produce no visible content', () => {
  const view = new Screen(size)
  write(view, 'normal\x1b[?10')
  assert.equal(write(view, '49h\x1b[31malt\x1b[m').lines[0], 'alt')
  assert.equal(write(view, '\x1b[?1049h\x1b[?1049l!').lines[0], 'normal!')
  write(view, '\x1bc\x1b]52;c;hidden\x07\x1bPmessage\x1b')
  write(view, '\\\x1b_hidden\x1b\\\u009dhidden\u009c')
  assert.equal(write(view, '\x1b[9'.padEnd(4200, '9') + 'Hok\u202e.\u2066').text, 'ok.\n\n')
})

test('combining marks, control strings, and output volume cannot grow the viewport without bound', () => {
  assert.throws(() => new Screen({ cols: 121, rows: 1 }))
  assert.throws(() => new Screen({ cols: 2, rows: 61 }))
  assert.throws(() => new Screen({ cols: 2.5, rows: 1 }))
  const view = new Screen({ cols: 2, rows: 1 })
  assert.equal(write(view, 'a' + '\u0301'.repeat(30000)).text.length, 24)
  assert.equal(write(view, '\x1bc\x1b]' + 'n'.repeat(32766)).text, '')
  assert.equal(write(view, '\x07' + 'A'.repeat(32768)).text, 'AA')
  assert.equal(write(view, '中').text, '中')
})

test('erase to the right keeps the full last cell while wrapping is pending', () => {
  for (const cols of [8, 42]) {
    for (const text of ['x'.repeat(cols), 'x'.repeat(cols - 2) + '中']) {
      for (const code of ['K', '0K', 'J', '0J', '1K', '1J', '2K', '2J']) {
        const view = new Screen({ cols, rows: 3 })
        write(view, '\x1b[3;1Htail\x1b[H')
        for (const byte of Buffer.from(text + '\x1b[' + code)) view.write(Uint8Array.of(byte))
        const preserved = /^[12]/.test(code) ? '' : text
        const below = code.endsWith('J') && code !== '1J' ? '' : 'tail'
        assert.deepEqual(view.snapshot().lines, [preserved, '', below])
        assert.deepEqual(write(view, 'Y').lines, [preserved, 'Y', below])
      }
    }
    const view = new Screen({ cols, rows: 3 })
    const line = 'y'.repeat(cols)
    assert.equal(write(view, line + '\x1b[' + cols + 'G\x1b[K').lines[0], line.slice(0, -1))
  }
})
