import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import ky from 'ky'
import { z } from 'zod'
import { readConfig, readLocal, writeLocal } from '../src/storage.js'

const exec = promisify(execFile)
const day = 24 * 60 * 60 * 1000
const tokenSchema = z.string().regex(/^[a-zA-Z0-9]{8,1024}$/)
const savedTokenSchema = z.object({ target: z.string(), token: tokenSchema })

const stateSchema = z.object({
  target: z.string(),
  checkedAt: z.number(),
  renewedAt: z.number().optional(),
  remainingSeconds: z.number().optional(),
  status: z.enum(['ok', 'error']),
  message: z.string()
})

class RenewalError extends Error {}

export function developerTarget(tvHost: string, profiles: unknown) {
  const device = z
    .array(
      z.object({
        name: z.string(),
        host: z.ipv4(),
        port: z.coerce.number().int(),
        username: z.string()
      })
    )
    .parse(profiles)
    .find((profile) => profile.name === 'smart-tv')

  if (
    !device ||
    device.host !== tvHost ||
    device.port !== 9922 ||
    device.username !== 'prisoner'
  )
    throw new RenewalError(
      'The saved smart-tv developer profile must match the TV address in Room setup.'
    )

  return `${device.name}@${device.host}:${device.port}`
}

async function readSaved(name: string) {
  try {
    return await readLocal(name)
  } catch {
    return undefined
  }
}

export async function readRenewalHistory() {
  const history = stateSchema.safeParse(await readSaved('devmode-renewal.json'))
  return history.success ? history.data : undefined
}

// Same authenticated session flow used by webOS Dev Manager's renewal script.
// The token stays in ignored owner-only storage and request URLs stay out of logs.
// https://github.com/webosbrew/dev-manager-desktop/blob/v1.99.21/src/app/info/renew-script/renew-script.sh.ts
async function sessionToken(target: string) {
  try {
    const { stdout } = await exec(
      'pnpm',
      [
        'tv:cli',
        'ares-novacom',
        '--device',
        'smart-tv',
        '--run',
        'cat /var/luna/preferences/devmode_enabled'
      ],
      { timeout: 15000, maxBuffer: 16384 }
    )

    const token = stdout
      .split(/\r?\n/)
      .find((line) => tokenSchema.safeParse(line.trim()).success)
      ?.trim()

    if (token) {
      await writeLocal('devmode-token.json', { target, token })
      return token
    }
  } catch {
    // An already-cached token permits renewal while the TV is off.
  }

  const saved = savedTokenSchema.safeParse(
    await readSaved('devmode-token.json')
  )

  if (saved.success && saved.data.target === target) return saved.data.token

  throw new RenewalError(
    'Turn on the TV with Developer Mode enabled to cache its session.'
  )
}

const responseSchema = z.object({
  result: z.string(),
  errorMsg: z.string().optional()
})

async function sessionRequest(action: 'Check' | 'Reset', token: string) {
  try {
    const response = responseSchema.parse(
      await ky
        .get(`https://developer.lge.com/secure/${action}DevModeSession.dev`, {
          searchParams: { sessionToken: token },
          timeout: 10000,
          retry: 0,
          redirect: 'error'
        })
        .json()
    )

    if (response.result !== 'success') throw new Error('Unsuccessful response')
    return response
  } catch {
    throw new RenewalError(
      `LG Developer Mode ${action.toLowerCase()} request failed.`
    )
  }
}

function remainingSeconds(value: unknown): number {
  const duration = z
    .string()
    .regex(/^\d{1,4}:[0-5]\d:[0-5]\d$/)
    .parse(value)

  const [hours, minutes, seconds] = duration.split(':').map(Number)
  return hours! * 3600 + minutes! * 60 + seconds!
}

export async function renewDeveloperMode(force = false) {
  let target: string | undefined
  let renewedAt: number | undefined

  try {
    const config = await readConfig()

    const profiles: unknown = JSON.parse(
      await readFile(
        join(homedir(), '.webos', 'tv', 'novacom-devices.json'),
        'utf8'
      )
    )

    target = developerTarget(config.tvHost, profiles)
    const previous = await readRenewalHistory()
    if (previous?.target === target) renewedAt = previous.renewedAt

    if (
      !force &&
      previous?.status === 'ok' &&
      renewedAt &&
      Date.now() - renewedAt < day &&
      Date.now() >= renewedAt
    )
      return

    const token = await sessionToken(target)

    const before = remainingSeconds(
      (await sessionRequest('Check', token)).errorMsg
    )

    if (before <= 0)
      throw new RenewalError(
        'Developer Mode session has expired. Enable it on the TV again.'
      )

    await sessionRequest('Reset', token)

    const after = remainingSeconds(
      (await sessionRequest('Check', token)).errorMsg
    )

    if (after < before - 60 || after < 999 * 3600)
      throw new RenewalError(
        'LG accepted renewal but its countdown did not confirm an extended session.'
      )

    const now = Date.now()

    await writeLocal('devmode-renewal.json', {
      target,
      checkedAt: now,
      renewedAt: now,
      remainingSeconds: after,
      status: 'ok',
      message: 'Background renewal accepted and LG cloud countdown verified.'
    })

    console.log(
      `Developer Mode renewed. LG cloud reports ${Math.floor(after / 3600)} hours remaining.`
    )
  } catch (err) {
    // Only fixed messages originate here. Never log CLI output or HTTP error objects.
    const message =
      err instanceof RenewalError
        ? err.message
        : 'LG Developer Mode returned invalid data or its private state could not be saved.'

    await writeLocal('devmode-renewal.json', {
      target,
      checkedAt: Date.now(),
      renewedAt,
      status: 'error',
      message
    })

    console.error(message)
  }
}

export function startDeveloperRenewal() {
  let pending = false
  let stopped = false

  const check = async () => {
    if (pending || stopped) return
    pending = true

    try {
      await renewDeveloperMode()
    } catch {
      console.error('Developer Mode renewal state could not be saved.')
    } finally {
      pending = false
    }
  }

  void check()
  // Successful renewal is daily. Failures retry hourly and after the Mac wakes.
  const timer = setInterval(() => void check(), 60 * 60 * 1000)
  timer.unref()

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
