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
const transferCommit = '12da7398aea001292abe93f75ab0083bfd73b5245c8cf801a5679318409367a4'
const transferPath = 'contracts/transfer/v1/fixtures/'
git('merge-base', '--is-ancestor', commit, transferCommit)
const transferCases = []
for (const file of git('ls-tree', '-r', '--name-only', transferCommit, transferPath)
  .trim()
  .split('\n')) {
  const [kind, name] = file.slice(transferPath.length).split('/')
  if (!name.endsWith('.json')) continue
  const role = name.split('.')[0]
  if (['create', 'issued', 'listing', 'status'].includes(role))
    transferCases.push({ kind, role, name, raw: git('show', transferCommit + ':' + file) })
}
if (!transferCases.length) throw new Error('Missing Transfer V1 fixtures')
writeFileSync(
  new URL('../tests/fixtures/transfer-v1.json', import.meta.url),
  JSON.stringify({ commit: transferCommit, cases: transferCases }, null, 2) + '\n',
)
console.log('Synced', transferCases.length, 'Core transfer fixtures')
const keysCommit = '00cd1a5065a03ba2d239b822fb4b5f70b7d96e6e94cf2848f78c0d706016b8fd'
const keysPath = 'contracts/host-keys/v1/fixtures/'
git('merge-base', '--is-ancestor', transferCommit, keysCommit)
const keysCases = []
for (const file of git('ls-tree', '-r', '--name-only', keysCommit, keysPath).trim().split('\n')) {
  const [kind, name] = file.slice(keysPath.length).split('/')
  if (!name.endsWith('.json')) continue
  keysCases.push({ kind, name, raw: git('show', keysCommit + ':' + file) })
}
if (keysCases.length !== 94) throw new Error('Unexpected Host Keys V1 fixtures')
writeFileSync(
  new URL('../tests/fixtures/host-keys-v1.json', import.meta.url),
  JSON.stringify({ commit: keysCommit, cases: keysCases }, null, 2) + '\n',
)
console.log('Synced', keysCases.length, 'Core host key fixtures')
