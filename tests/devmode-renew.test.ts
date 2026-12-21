import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  developerTarget,
  readRenewalHistory
} from '../scripts/devmode-renew.js'

await test('developer renewal identity rejects a profile for a different TV or login', () => {
  const device = {
    name: 'smart-tv',
    host: '192.168.0.217',
    port: '9922',
    username: 'prisoner'
  }

  assert.equal(
    developerTarget(device.host, [device]),
    'smart-tv@192.168.0.217:9922'
  )

  assert.throws(() => developerTarget('192.168.1.217', [device]), /must match/)

  assert.throws(
    () => developerTarget(device.host, [{ ...device, username: 'root' }]),
    /must match/
  )
})

await test('malformed renewal history permits a fresh renewal instead of failing every retry', async () => {
  const original = process.cwd()
  const directory = await mkdtemp(join(tmpdir(), 'smart-tv-renewal-'))

  try {
    process.chdir(directory)
    await mkdir('.local')
    await writeFile('.local/devmode-renewal.json', '{interrupted write')
    assert.equal(await readRenewalHistory(), undefined)

    await writeFile(
      '.local/devmode-renewal.json',
      JSON.stringify({
        target: 'smart-tv@192.168.0.217:9922',
        status: 'ok',
        message: 'verified',
        checkedAt: 123,
        renewedAt: 123
      })
    )

    assert.equal((await readRenewalHistory())?.renewedAt, 123)
  } finally {
    process.chdir(original)
    await rm(directory, { recursive: true, force: true })
  }
})
