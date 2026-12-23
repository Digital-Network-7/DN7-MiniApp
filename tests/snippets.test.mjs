import assert from 'node:assert/strict'
import test from 'node:test'
import { saved } from './catalog.mjs'
import core from '../dist/core/snippets.js'
import panels from '../dist/runtime/snippets.js'
import { clock } from './shared.mjs'

test('saved lines retain spaces and original UTF-8 while rejecting hidden and noncanonical text', () => {
  const parse = (patch) => core.snippet({ ...saved(2), ...patch })
  const edge = '🧑'.repeat(512)
  assert.equal(parse({ command: edge }).command, edge)
  assert.equal(parse({ command: '  你好\u00a0  ' }).command, '  你好\u00a0  ')
  assert.equal(parse({ name: '界'.repeat(80) }).name.length, 80)
  for (const patch of [
    { name: '' },
    { name: ' a' },
    { name: '界'.repeat(81) },
    { command: '' },
    { command: '   ' },
    { version: 0 },
    { extra: true },
    { command: edge + 'x' },
  ]) {
    assert.throws(() => parse(patch))
  }
  for (const invisible of [
    '\r',
    '\n',
    '\t',
    '\x00',
    '\x85',
    '\u200b',
    '\u200c',
    '\u2028',
    '\u2029',
    '\u202e',
    '\u2066',
    '\ufeff',
    '\ufe0f',
    '\u034f',
    '\u3164',
    '\u{e0100}',
    '\ud800',
  ]) {
    for (const field of ['name', 'command'])
      assert.throws(() => parse({ [field]: 'a' + invisible + 'b' }))
  }
})
test('time checks still reject a late tap with a suspended timer or a reversed wall clock', async () => {
  for (const elapsed of [30_000, -1, NaN]) {
    const time = clock()
    let now = time.now()
    const row = saved(2)
    let state
    const panel = new panels.SnippetPanel({
      clock: { now: () => now, after: time.after },
      nonce: () => 'n',
      draw: (view) => {
        state = view
      },
      fill: () => assert.fail('must not fill'),
      load: async () => ({
        items: [row],
        destination: {},
        confirm: () => assert.fail('must not query'),
      }),
      active: () => true,
    })
    await panel.open()
    panel.select(row.id)
    now += elapsed
    await panel.confirm('n')
    assert.equal(state.phase, 'stale')
    assert.equal(state.preview, null)
    assert.equal(time.pending(), 0)
  }
})
