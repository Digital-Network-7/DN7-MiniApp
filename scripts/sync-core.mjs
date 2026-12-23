import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const repo = process.argv[2] ?? '../DN7-Core'
const commit = '646b66636c5830730f5f8c85bf37d4353b3d3d95e4492fb0bf526b93d5f6f147'
const git = (...args) =>
  execFileSync('git', ['--no-replace-objects', '-C', repo, ...args], { encoding: 'utf8' })
if (git('rev-parse', 'v0.1.0-rc.1^{commit}').trim() !== commit)
  throw new Error('Unexpected Core release candidate')
const root = 'contracts/v1/'
const read = (path) => git('show', commit + ':' + root + path)
const cases = []
for (const path of git('ls-tree', '-r', '--name-only', commit, root + 'fixtures')
  .trim()
  .split('\n')) {
  const file = path.slice(root.length)
  const [, kind, direction, name] = file.split('/')
  if (['client', 'request', 'issued', 'relay'].includes(direction) && name.endsWith('.json')) {
    cases.push({ kind, direction, name, raw: read(file) })
  }
}
const vectors = JSON.parse(read('vectors/pty-chunks.json'))
writeFileSync(
  new URL('../tests/fixtures/terminal-v1.json', import.meta.url),
  JSON.stringify({ commit, cases, vectors }, null, 2) + '\n',
)
console.log('Synced', cases.length, 'Core terminal fixtures')
