import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import runtime from '../dist/runtime/page.js'
import config from '../dist/runtime/settings.js'
import binary from '../dist/core/binary.js'
import { clock } from './shared.mjs'

test('regular builds keep native networking off and carry exact DN7 artwork', () => {
  assert.equal(config.settings, null)
  const icon = readFileSync('dist/assets/dn7.png')
  assert.equal(
    createHash('sha256').update(icon).digest('hex'),
    '9bafdf325bd8ad3f2648486438042ccaeca55c4dce74b65f54ea24c0e99d60b4',
  )
})

test('native page files, control names and input handlers agree with the offline controller', () => {
  const spec = runtime.createPage({}, null, clock())
  const manifest = JSON.parse(readFileSync('dist/app.json', 'utf8'))
  assert.deepEqual(manifest.pages, ['pages/hosts/index'])
  for (const page of manifest.pages) {
    const base = join('dist', page)
    for (const extension of ['js', 'wxss', 'json', 'wxml'])
      assert.ok(existsSync(base + '.' + extension))
    const index = readFileSync(base + '.wxml', 'utf8')
    assert.match(index, /带宽\s+{{plan\.currentSpeed}}\s*·\s*调度\s+{{plan\.currentRank}}/)
    assert.match(index, /带宽\s+{{item\.speed}}\s*·\s*调度\s+{{item\.priority}}/)
    assert.match(index, /<import src="\.\/editor\.wxml"/)
    const editor = readFileSync(join('dist', 'pages', 'hosts', 'editor.wxml'), 'utf8')
    assert.match(readFileSync(base + '.wxss', 'utf8'), /editor\.wxss/)
    assert.ok(existsSync(join('dist', 'pages', 'hosts', 'editor.wxss')))
    assert.doesNotMatch(editor, /data-field="(?:password|private_key|id|version|identity_id)"/)
    assert.match(editor, /data-action="preview"/)
    assert.match(editor, /data-action="save"/)
    assert.match(index, /<import src="\.\/hostkeys\.wxml"/)
    const keys = readFileSync(join('dist', 'pages', 'hosts', 'hostkeys.wxml'), 'utf8')
    assert.match(readFileSync(base + '.wxss', 'utf8'), /hostkeys\.wxss/)
    assert.ok(existsSync(join('dist', 'pages', 'hosts', 'hostkeys.wxss')))
    assert.match(keys, /item\.fingerprint/)
    assert.match(keys, /data-action="confirm"/)
    assert.match(keys, /data-action="revoke"/)
    assert.doesNotMatch(keys, /data-(?:version|device|identity|fingerprint|target)=/)
    const networks = readFileSync(join('dist', 'pages', 'hosts', 'networks.wxml'), 'utf8')
    assert.match(index, /networks\.wxml/)
    assert.match(readFileSync(base + '.wxss', 'utf8'), /networks\.wxss/)
    assert.ok(existsSync(join('dist', 'pages', 'hosts', 'networks.wxss')))
    assert.doesNotMatch(networks, /csrf|ticket|relay_id|peer_key|network_id|revision/)
    assert.match(networks, /bindsubmit="networkSubmit"/)
    const monitor = readFileSync(join('dist', 'pages', 'hosts', 'monitor.wxml'), 'utf8')
    assert.match(index, /item\.kind === 'agent'[\s\S]{1,225}bindtap="monitorDevice"/)
    assert.match(index, /import src="\.\/monitor\.wxml"/)
    assert.match(readFileSync(base + '.wxss', 'utf8'), /monitor\.wxss/)
    assert.ok(existsSync(join('dist', 'pages', 'hosts', 'monitor.wxss')))
    assert.doesNotMatch(monitor, /csrf|agent_id|revision|device_id|relay_id|session_id/)
    assert.match(monitor, /bindsubmit="monitorSubmit"/)
    const template = [index, editor, keys, networks, monitor].join('\n')
    const names = [...template.matchAll(/\bbind(?:tap|input|confirm|submit)="([^"]+)"/g)].map(
      (m) => m[1],
    )
    assert.ok(names.includes('open') && names.includes('back') && names.includes('submit'))
    for (const name of names) assert.equal(typeof spec[name], 'function', name)
    for (const [, key] of template.matchAll(/\bdata-key="([^"]+)"/g)) {
      if (key !== 'ctrl') assert.doesNotThrow(() => binary.shortcut(key))
    }
    const stack = []
    for (const [tag, end, name] of template.matchAll(/<(\/?)([a-z-]+)(?:[^"<>]|"[^"]*")*?>/g)) {
      if (end) assert.equal(stack.pop(), name)
      else if (!tag.endsWith('/>')) stack.push(name)
    }
    assert.deepEqual(stack, [])
    assert.match(template, /尚未经过微信真机验证/)
    assert.doesNotMatch(template, /<(?:web-view|rich-text)\b/)
  }
})

test('an explicit settings build is isolated, rejects extra fields and returns to offline mode on the next default build', () => {
  const work = mkdtempSync(join(tmpdir(), 'dn7-mini-config-'))
  try {
    for (const dir of ['src', 'dist']) cpSync(dir, join(work, dir), { recursive: true })
    const path = join(work, 'config.local.json')
    const settings = JSON.parse(readFileSync('config.example.json', 'utf8'))
    const read = () => readFileSync(join(work, 'dist/runtime/settings.js'), 'utf8')
    const build = (...args) =>
      spawnSync(process.execPath, [resolve('scripts/build.mjs'), ...args], {
        cwd: work,
        encoding: 'utf8',
      })
    assert.equal(build('--configured').status, 1)
    writeFileSync(path, JSON.stringify({ ...settings, credentials: 'disallowed' }))
    assert.equal(build('--configured').status, 1)
    assert.doesNotMatch(read(), /disallowed/)
    writeFileSync(path, JSON.stringify(settings))
    assert.equal(build('--configured').status, 0)
    assert.ok(read().includes(JSON.stringify(settings)))
    assert.equal(build().status, 0)
    assert.match(read(), /exports.settings=null/)
    assert.ok(!read().includes(settings.origin))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
