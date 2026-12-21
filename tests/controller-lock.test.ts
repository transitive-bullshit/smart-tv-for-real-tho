import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireControllerLock } from '../src/controller-lock.js'

await test('canonical checkout reservation rejects a second owner and releases on close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-tv-lock-'))
  const alias = directory + '-alias'
  await symlink(directory, alias)
  const lock = await acquireControllerLock(directory)

  try {
    await assert.rejects(
      acquireControllerLock(alias),
      /reservation is occupied/
    )

    await new Promise<void>((done) => {
      lock.close(() => done())
    })

    const replacement = await acquireControllerLock(alias)

    await new Promise<void>((done) => {
      replacement.close(() => done())
    })
  } finally {
    if (lock.listening) lock.close()
    await rm(alias, { force: true })
    await rm(directory, { recursive: true })
  }
})

await test('OS releases a controller reservation after the owner crashes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'smart-tv-crash-lock-'))

  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      'import {acquireControllerLock} from "./src/controller-lock.ts"; await acquireControllerLock(process.argv[1]); process.stdout.write("ready");',
      directory
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )

  try {
    await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
      once(child, 'exit').then(() => {
        throw new Error('Reservation owner exited before it was ready.')
      })
    ])

    await assert.rejects(
      acquireControllerLock(directory),
      /reservation is occupied/
    )

    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    const replacement = await acquireControllerLock(directory)

    await new Promise<void>((done) => {
      replacement.close(() => done())
    })
  } finally {
    child.kill('SIGKILL')
    await rm(directory, { recursive: true })
  }
})
