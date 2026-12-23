import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { validateSettings } from './destinations.mjs'

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--configured'))
  throw new Error('Unexpected build arguments')
const root = 'src'
for (const name of readdirSync(root, { recursive: true })) {
  if (!/\.(?:json|wxml|wxss|png)$/.test(name)) continue
  const out = join('dist', name)
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(join(root, name), out)
}
const configured = process.argv[2] === '--configured'
const settings = configured
  ? validateSettings(JSON.parse(readFileSync('config.local.json', 'utf8')))
  : null
const app = JSON.parse(readFileSync('dist/app.json', 'utf8'))
if (!Array.isArray(app.pages) || !app.pages.length || new Set(app.pages).size !== app.pages.length)
  throw new Error('Expected unique page paths')
const required = ['runtime/settings.js', 'app.js', 'app.wxss', 'assets/dn7.png']
for (const page of app.pages) {
  if (typeof page !== 'string' || !/^pages\/[a-z0-9-]+\/index$/.test(page))
    throw new Error('Invalid page path')
  for (const extension of ['js', 'json', 'wxml', 'wxss']) required.push(page + '.' + extension)
}
for (const name of required)
  if (!existsSync(join('dist', name))) throw new Error('Missing bundle file ' + name)
writeFileSync(
  'dist/runtime/settings.js',
  "'use strict'\nexports.settings=" + JSON.stringify(settings) + '\n',
)
console.log(
  configured ? 'Built with explicit local settings' : 'Built disconnected, no endpoints enabled',
)
