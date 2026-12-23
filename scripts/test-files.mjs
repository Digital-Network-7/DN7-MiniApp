import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Condition, runFixture, settings, verify } from './terminal-fixture.mjs'
import { exchangeFor, source, staging } from './file-fixture.mjs'
import { transferPolicy } from './destinations.mjs'
import runtime from '../dist/runtime/native.js'
import timers from '../dist/runtime/timers.js'
import server from '../dist/core/server.js'
import operations from '../dist/core/transfer/task.js'

async function exercise({ host, id, live, logout }, transfer) {
  const directory = await mkdtemp(join(tmpdir(), 'dn7-mini-files-'))
  const port = runtime.native(host, settings, timers.clock)
  const api = new server.Server(port.http, port.permits, port.id)
  try {
    await api.load()
    const files = await api.files(transferPolicy(settings.origin, [transfer.origin]))
    verify(files.targets.length === 1 && files.targets[0].device_id === id, 'file permission')
    const target = files.targets[0]
    const identity = { device_id: id, identity_id: target.identity_id }
    const exchange = exchangeFor(transfer, live)
    const make = async (request, selection, send = exchange) => {
      const intent = await files.prepare({ ...identity, ...request })
      return new operations.Task(intent, selection, send, timers.clock)
    }
    const list = async (path) => {
      const task = await make({ operation: 'list', path }, { operation: 'list' })
      const found = await task.run()
      verify(found.phase === 'succeeded' && found.bytes === '0', 'real directory lookup')
      return task.directory()
    }
    const upload = async (path, bytes, send) => {
      const request = { operation: 'upload', path, upload_bytes: String(bytes.length) }
      const task = await make(request, { operation: 'upload', source: source(bytes) }, send)
      return task.run()
    }
    const download = async (path, bytes, dest, send) => {
      const task = await make(
        { operation: 'download', path },
        {
          operation: 'download',
          bytes,
          open: () => staging(directory, dest),
        },
        send,
      )
      return task.run()
    }
    const root = await list('')
    verify(
      root.some((row) => row.name === 'Notes' && row.kind === 'directory'),
      'authorized root directory',
    )
    const notes = await list('Notes')
    const chinese = notes.find((row) => row.name === '欢迎.txt')
    verify(chinese?.kind === 'file', 'UTF-8 directory entry')
    const first = await download('Notes/欢迎.txt', chinese.bytes, 'greeting')
    verify(
      first.phase === 'succeeded' &&
        (await readFile(join(directory, 'greeting'), 'utf8')) === '第七网络\n',
      'exact UTF-8 download',
    )

    const empty = await upload('empty-mini', Buffer.alloc(0))
    verify(empty.phase === 'succeeded' && empty.bytes === '0', 'zero-length upload')
    verify(
      (await download('empty-mini', '0', 'empty')).phase === 'succeeded' &&
        (await readFile(join(directory, 'empty'))).length === 0,
      'zero-length download',
    )

    const data = randomBytes(1024 * 1024 + 17)
    const file = 'Notes/测试.bin'
    let lost = false
    const large = await upload(file, data, async (query, stop) => {
      const reply = await exchange(query, stop)
      verify(reply.status === 200, 'lost PUT response fixture')
      reply.close()
      lost = true
      throw new Condition('simulated loss of a committed upload response')
    })
    verify(
      lost && large.phase === 'succeeded' && large.bytes === String(data.length),
      'read-only PUT confirmation',
    )
    const entries = await list('Notes')
    const copied = entries.find((row) => row.name === '测试.bin')
    verify(copied?.kind === 'file' && copied.bytes === String(data.length), 'committed file metadata')
    const refusal = await upload(file, Buffer.from('new'))
    verify(refusal.phase === 'failed', 'existing remote file is preserved')
    const complete = await download(file, copied.bytes, 'binary')
    verify(
      complete.phase === 'succeeded' && (await readFile(join(directory, 'binary'))).equals(data),
      'binary round trip',
    )

    await writeFile(join(directory, 'prior'), 'original', { flag: 'wx', mode: 0o600 })
    const short = await download(file, copied.bytes, 'prior', async (query, stop) => {
      const reply = await exchange(query, stop)
      let total = 0
      return {
        ...reply,
        async read(token) {
          const chunk = await reply.read(token)
          if (!chunk) return null
          total += chunk.length
          if (total === data.length) return chunk.length > 1 ? chunk.subarray(0, -1) : null
          return chunk
        },
      }
    })
    verify(
      short.phase === 'failed' &&
        !short.localCleanupPending &&
        (await readFile(join(directory, 'prior'), 'utf8')) === 'original',
      'incomplete HTTP body preserved prior local bytes',
    )
    const same = await download('Notes/欢迎.txt', chinese.bytes, 'prior')
    verify(
      same.phase === 'conflict' &&
        !same.localCleanupPending &&
        (await readFile(join(directory, 'prior'), 'utf8')) === 'original',
      'exclusive local publication',
    )
    verify(
      (await readdir(directory)).sort().join(',') === 'binary,empty,greeting,prior',
      'staging cleanup',
    )

    let ready
    const waiting = new Promise((resolve) => {
      ready = resolve
    })
    const paused = await make(
      { operation: 'list', path: '' },
      { operation: 'list' },
      (_, stop) =>
        new Promise((_, reject) => {
          stop.listen(() => reject(new Condition('cancelled prior to redemption')))
          ready()
        }),
    )
    const pending = paused.run()
    await Promise.race([
      waiting,
      pending.then(() => {
        throw new Condition('pre-redemption pause')
      }),
    ])
    paused.cancel()
    verify((await pending).phase === 'cancelled', 'owner cancellation')
    await logout()
    let expired = false
    try {
      await api.files(transferPolicy(settings.origin, [transfer.origin]))
    } catch (error) {
      expired = error.problem === 'wrong-session'
    }
    verify(expired, 'logout invalidated file access')
  } finally {
    api.clear()
    port.release()
    await rm(directory, { recursive: true, force: true })
  }
}
try {
  await runFixture(process.argv.slice(2), exercise, { files: true })
  console.log(
    'Loopback SFTP passed. UTF-8, empty and 1 MiB + 17 bytes, confirmed lost PUT response, no overwrite, short local read, cancellation and logout.',
  )
} catch (error) {
  console.error(
    'Local SFTP check failed during ' +
      (error instanceof Condition ? error.message : 'unexpected fixture operation') +
      '.',
  )
  process.exitCode = 1
}
