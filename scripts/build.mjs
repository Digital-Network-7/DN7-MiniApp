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
if (existsSync('dist/runtime/settings.js')) {
  writeFileSync(
    'dist/runtime/settings.js',
    "'use strict'\nexports.settings=" + JSON.stringify(settings) + '\n',
  )
}
console.log(
  configured ? 'Built with explicit local settings' : 'Built disconnected, no endpoints enabled',
)
