import { spawn, execFile } from 'node:child_process'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  mkdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import type { NetworkInterfaceInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import ky from 'ky'
import { z } from 'zod'
import { readConfig, readLocal } from '../src/storage.js'
import { acquireControllerLock } from '../src/controller-lock.js'
import { startDeveloperRenewal } from './devmode-renew.js'

const exec = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const label = 'it.transitivebullsh.smarttv.controller'
const logs = join(root, '.local', 'service')
const plist = join(homedir(), 'Library', 'LaunchAgents', label + '.plist')
const domain = 'gui/' + process.getuid?.()
const target = domain + '/' + label

const port = () =>
  z.coerce
    .number()
    .int()
    .min(1024)
    .max(65535)
    .parse(process.env.PORT ?? 3210)

const installedAgentSchema = z.object({
  WorkingDirectory: z.string(),
  EnvironmentVariables: z
    .object({
      PORT: z.coerce.number().int().min(1024).max(65535).optional()
    })
    .optional()
})

async function installedAgent() {
  try {
    await access(plist)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }

  const result = await exec('/usr/bin/plutil', [
    '-convert',
    'json',
    '-o',
    '-',
    plist
  ])

  return installedAgentSchema.parse(JSON.parse(result.stdout))
}

async function installedPort() {
  const agent = await installedAgent()
  return agent ? (agent.EnvironmentVariables?.PORT ?? 3210) : port()
}

export function findDisplayHost(
  tvHost: string,
  interfaces: Record<
    string,
    NetworkInterfaceInfo[] | undefined
  > = networkInterfaces(),
  routeInterface?: string
) {
  const tv = z.ipv4().parse(tvHost).split('.').map(Number)

  const available = routeInterface
    ? [interfaces[routeInterface]]
    : Object.values(interfaces)

  const privateAddresses = available
    .flatMap((addresses) => addresses ?? [])
    .filter((address) => {
      if (address.internal || address.family !== 'IPv4') return false
      const local = address.address.split('.').map(Number)

      const privateAddress =
        local[0] === 10 ||
        (local[0] === 192 && local[1] === 168) ||
        (local[0] === 172 && local[1]! >= 16 && local[1]! <= 31)

      return privateAddress
    })

  return (
    privateAddresses.find((address) => {
      const local = address.address.split('.').map(Number)

      return address.netmask
        .split('.')
        .map(Number)
        .every((mask, index) => (local[index]! & mask) === (tv[index]! & mask))
    })?.address ?? (routeInterface ? privateAddresses[0]?.address : undefined)
  )
}

async function resolveDisplayHost(tvHost: string) {
  try {
    const result = await exec(
      '/sbin/route',
      ['-n', 'get', z.ipv4().parse(tvHost)],
      { timeout: 3000, maxBuffer: 32768 }
    )

    const routeInterface = result.stdout.match(/^\s*interface:\s*(\S+)/m)?.[1]

    return routeInterface
      ? findDisplayHost(tvHost, networkInterfaces(), routeInterface)
      : undefined
  } catch {
    return undefined
  }
}

function xml(value: string) {
  return value.replace(
    /[<>&"']/g,
    (character) =>
      ({
        '<': '&lt;',
        '>': '&gt;',
        '&': '&amp;',
        '"': '&quot;',
        "'": '&apos;'
      })[character]!
  )
}

export function launchAgent(
  runtime: string,
  searchPath: string,
  selectedPort = port()
) {
  const args = [
    runtime,
    '--import',
    'tsx',
    '--env-file-if-exists=.env',
    join(root, 'scripts', 'service.ts'),
    'run'
  ]

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map((arg) => '<string>' + xml(arg) + '</string>').join('')}</array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string><key>PORT</key><string>${selectedPort}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(join(logs, 'controller.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logs, 'controller-error.log'))}</string>
</dict></plist>
`
}

async function job() {
  try {
    return (await exec('/bin/launchctl', ['print', target])).stdout
  } catch (err) {
    const failure = err as { stderr?: string }

    if (
      /Could not find service|Could not find domain/.test(failure.stderr ?? '')
    )
      return undefined

    throw err
  }
}

async function checkOwnership() {
  const installed = await installedAgent()

  if (installed && installed.WorkingDirectory !== root)
    throw new Error(
      'This service label belongs to another checkout: ' +
        installed.WorkingDirectory
    )
}

export function listenerCandidates(output: string) {
  const processes: { pid: string; command: string; ports: number[] }[] = []
  let current: (typeof processes)[number] | undefined

  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      current = { pid: line.slice(1), command: '', ports: [] }
      processes.push(current)
    } else if (current && line.startsWith('c')) {
      current.command = line.slice(1)
    } else if (current) {
      const match = line.match(/^n(?:127\.0\.0\.1|\[::1\]):(\d+)$/)
      if (match) current.ports.push(Number(match[1]))
    }
  }

  return processes.filter((entry) =>
    /^(?:node|tsx|python)/i.test(entry.command)
  )
}

async function rejectLegacyController() {
  let output: string

  try {
    output = (
      await exec('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'], {
        timeout: 5000,
        maxBuffer: 1048576
      })
    ).stdout
  } catch (err) {
    const failure = err as { code?: number; stderr?: string }
    if (failure.code === 1 && !failure.stderr?.trim()) return
    throw err
  }

  const canonical = await realpath(root)

  const signature = z.object({
    config: z.object({ enabled: z.boolean(), cooldownSeconds: z.number() }),
    launches: z.number(),
    events: z.array(z.unknown())
  })

  for (const candidate of listenerCandidates(output)) {
    let cwd: string

    try {
      const result = await exec(
        '/usr/sbin/lsof',
        ['-a', '-p', candidate.pid, '-d', 'cwd', '-Fn'],
        { timeout: 3000, maxBuffer: 16384 }
      )

      const path = result.stdout.match(/^n(.+)$/m)?.[1]
      if (!path) continue
      cwd = await realpath(path)
    } catch {
      continue
    }

    if (cwd !== canonical) continue

    for (const candidatePort of new Set(candidate.ports)) {
      const response = await ky
        .get('http://127.0.0.1:' + candidatePort + '/api/ambient/automatic', {
          timeout: 1500,
          retry: 0
        })
        .json<unknown>()
        .catch(() => undefined)

      if (signature.safeParse(response).success) {
        throw new Error(
          'A controller for this checkout is already listening on loopback port ' +
            candidatePort +
            '. Stop that controller before installing the login service.'
        )
      }
    }
  }
}

async function assertPortAvailable(selectedPort: number, host = '127.0.0.1') {
  await new Promise<void>((done, fail) => {
    const probe = createServer()
    probe.once('error', fail)
    probe.listen(selectedPort, host, () => probe.close(() => done()))
  })
}

async function install() {
  await checkOwnership()

  for (const executable of ['uv', 'pnpm']) {
    const directories = (process.env.PATH ?? '').split(':')

    const available = await Promise.all(
      directories.map(async (directory) => {
        try {
          await access(join(directory, executable), constants.X_OK)
          return true
        } catch {
          return false
        }
      })
    )

    if (!available.some(Boolean))
      throw new Error(executable + ' must be on PATH before installation.')
  }

  await access(join(root, 'node_modules', 'tsx'))
  await access(join(root, 'tv', 'display', 'assets'))
  await access(join(root, 'tv', 'ambient', 'assets'))
  const previousPort = await installedPort()

  if (await job()) {
    await exec('/bin/launchctl', ['bootout', target])

    // launchctl can return before the old controller closes its listeners.
    for (let attempt = 0; attempt < 20; attempt++) {
      if (
        await assertPortAvailable(previousPort).then(
          () => true,
          () => false
        )
      )
        break

      await sleep(500)
    }
  }

  const reservation = await acquireControllerLock(root)

  await new Promise<void>((done) => {
    reservation.close(() => done())
  })

  await rejectLegacyController()
  const config = await readConfig()

  const displayAddress = config.tvHost
    ? await resolveDisplayHost(config.tvHost)
    : undefined

  try {
    await assertPortAvailable(port())

    if (displayAddress)
      await assertPortAvailable(
        z.coerce
          .number()
          .int()
          .min(1024)
          .max(65535)
          .parse(process.env.TV_DISPLAY_PORT ?? 3212),
        displayAddress
      )
  } catch {
    throw new Error(
      'The controller or TV feed port is occupied. Stop the existing controller or inspect that port before installing.'
    )
  }

  await mkdir(logs, { recursive: true, mode: 0o700 })
  await chmod(logs, 0o700)

  for (const name of ['controller.log', 'controller-error.log']) {
    await writeFile(join(logs, name), '', { flag: 'a', mode: 0o600 })
    await chmod(join(logs, name), 0o600)
  }

  await mkdir(dirname(plist), { recursive: true })

  const searchPath = [
    ...new Set([
      dirname(process.execPath),
      ...(process.env.PATH ?? '').split(':')
    ])
  ].join(':')

  await writeFile(plist + '.tmp', launchAgent(process.execPath, searchPath), {
    mode: 0o600
  })

  await exec('/usr/bin/plutil', ['-lint', plist + '.tmp'])
  await rename(plist + '.tmp', plist)
  await exec('/bin/launchctl', ['enable', target])
  await exec('/bin/launchctl', ['bootstrap', domain, plist])

  console.log(
    'Installed login service. Controller starts automatically and restarts after exit.'
  )

  await status()
}

async function status() {
  const current = await job()
  const selectedPort = await installedPort()
  console.log('Service:', current ? 'loaded' : 'not loaded')

  if (current) {
    for (const line of current
      .split('\n')
      .filter((line) => /^\s*(state|pid|last exit code) =/.test(line)))
      console.log(line.trim())
  }

  console.log('Controller URL: http://127.0.0.1:' + selectedPort)
  console.log('Logs:', logs)

  const renewal = z
    .object({
      status: z.string(),
      target: z.string().optional(),
      renewedAt: z.number().optional()
    })
    .safeParse(await readLocal('devmode-renewal.json'))

  if (renewal.success)
    console.log(
      'Developer Mode renewal:',
      renewal.data.status,
      renewal.data.target ?? 'target not recorded',
      renewal.data.renewedAt
        ? new Date(renewal.data.renewedAt).toISOString()
        : 'awaiting first renewal'
    )

  try {
    await ky.get('http://127.0.0.1:' + selectedPort + '/api/status', {
      timeout: 3000,
      retry: 0
    })

    console.log('HTTP health: responding')
  } catch {
    console.log('HTTP health: not responding')
  }
}

async function run() {
  const config = await readConfig()

  if (!config.tvHost)
    throw new Error(
      'Save the TV IPv4 address in Room setup before starting the service.'
    )

  const address = await resolveDisplayHost(config.tvHost)
  await mkdir(logs, { recursive: true, mode: 0o700 })
  const stopRenewal = startDeveloperRenewal()

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--env-file-if-exists=.env', 'src/server.ts'],
    {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        PORT: String(port()),
        TV_DISPLAY_HOST: address ?? '',
        PORTLESS_URL: ''
      }
    }
  )

  const startedAt = new Date().toISOString()

  const saveStatus = async () => {
    await writeFile(
      join(logs, 'status.json.tmp'),
      JSON.stringify(
        {
          servicePid: process.pid,
          controllerPid: child.pid,
          startedAt,
          checkedAt: new Date().toISOString(),
          displayHost: address ?? null,
          controllerUrl: 'http://127.0.0.1:' + port()
        },
        null,
        2
      ) + '\n',
      { mode: 0o600 }
    )

    await rename(join(logs, 'status.json.tmp'), join(logs, 'status.json'))
  }

  console.log(
    new Date().toISOString(),
    'Starting controller; TV feed:',
    address ?? 'waiting for matching LAN'
  )

  let stopping = false
  let healthFailures = 0
  let monitoring = false

  const stop = () => {
    if (stopping) return
    stopping = true
    clearInterval(monitor)
    stopRenewal()
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 10000).unref()
  }

  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)

  child.once('error', () => {
    console.error('Controller process could not start.')
    process.exit(1)
  })

  child.once('exit', (code) => process.exit(code ?? 1))

  const monitor = setInterval(() => {
    if (stopping || monitoring) return
    monitoring = true

    void readConfig()
      .then(async (latest) => {
        const currentAddress = latest.tvHost
          ? await resolveDisplayHost(latest.tvHost)
          : undefined

        if (latest.tvHost !== config.tvHost || currentAddress !== address) {
          console.log(
            new Date().toISOString(),
            'TV network changed; restarting controller.'
          )

          stop()
          return
        }

        const healthy = await ky
          .get('http://127.0.0.1:' + port() + '/api/status', {
            timeout: 5000,
            retry: 0
          })
          .then(
            () => true,
            () => false
          )

        healthFailures = healthy ? 0 : healthFailures + 1

        if (!stopping && healthFailures >= 3) {
          console.error(
            'Controller health failed three times; restarting controller.'
          )

          stop()
          return
        }

        await saveStatus()
      })
      .catch(() => {
        console.error('Could not read TV network configuration; retrying.')
      })
      .finally(() => {
        monitoring = false
      })
  }, 30000)

  await saveStatus().catch(() => {
    console.error('Could not save controller service status.')
  })
}

async function main() {
  const command = process.argv[2] ?? 'help'

  if (command === 'help' || command === '--help') {
    console.log(`Usage: pnpm service <install|status|restart|uninstall>
install     Start the controller now and at Mac login, with crash recovery.
status      Show launchd state, controller URL, HTTP health and log directory.
restart     Restart this checkout's installed controller.
uninstall   Stop and remove the login service. Saved device pairings are retained.

Requires macOS, pnpm, uv, installed dependencies and built TV assets.
The Mac must stay awake, logged in and on the TV's LAN for automatic ambient entry.
The service uses a stable process without source watching. Run restart after backend edits.
It renews Developer Mode daily, retries failures hourly, and caches its session privately.
The TV display feed follows this Mac's IPv4 address on the configured TV's subnet.`)

    return
  }

  if (process.platform !== 'darwin')
    throw new Error('Background login service requires macOS.')

  process.chdir(root)
  if (command === 'run') return run()
  if (command === 'status') return status()
  if (command === 'install') return install()
  await checkOwnership()

  if (command === 'restart') {
    if (!(await job()))
      throw new Error('Service is not loaded. Run pnpm service install.')

    await exec('/bin/launchctl', ['kickstart', '-k', target])
    return status()
  }

  if (command === 'uninstall') {
    if (await job()) await exec('/bin/launchctl', ['bootout', target])
    await rm(plist, { force: true })
    console.log('Removed controller login service.')
    return
  }

  throw new Error('Unknown service command. Run pnpm service --help.')
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  void main().catch((err: unknown) => {
    console.error(
      err instanceof Error ? err.message : 'Service command failed.'
    )

    process.exitCode = 1
  })
}
