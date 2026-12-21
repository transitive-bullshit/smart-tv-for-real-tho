import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const script = await readFile('tv/display/display.js', 'utf8')

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

function client(fetcher: typeof fetch, href?: string) {
  const listeners: Record<string, (event: unknown) => void> = {}

  const elements = Object.fromEntries(
    [
      'title',
      'message',
      'status',
      'dismiss',
      'detail',
      'source',
      'phase',
      'connection',
      'preview-controls',
      'preview-state',
      'preview-motion',
      'hud'
    ].map((id) => [
      id,
      {
        textContent: '',
        hidden: true,
        style: { opacity: '' },
        focus() {},
        addEventListener(type: string, fn: (event: unknown) => void) {
          listeners[id + ':' + type] = fn
        }
      }
    ])
  )

  let closed = false
  const timers = new Map<number, { run: () => void; delay: number }>()
  let next = 0

  runInNewContext(script, {
    URL,
    URLSearchParams,
    AbortController,
    fetch: fetcher,
    setTimeout: (fn: () => void, delay: number) => {
      const id = ++next
      timers.set(id, { run: fn, delay })
      return id
    },
    clearTimeout: (id: number) => timers.delete(id),
    document: {
      body: {
        dataset: {},
        style: { setProperty() {} },
        classList: { toggle() {}, add() {} }
      },
      getElementById: (id: string) => elements[id],
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners[type] = fn
      }
    },
    window: {
      innerWidth: 960,
      innerHeight: 440,
      location: href ? new URL(href) : undefined,
      close: () => {
        closed = true
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners[type] = fn
      }
    }
  })

  return { elements, listeners, timers, closed: () => closed }
}

const params = {
  url: 'http://192.168.1.2:3212/display/state',
  token: 'a'.repeat(43)
}

const frame = {
  mode: 'live',
  title: '<b>Actual request</b>',
  message: 'Command accepted · visible result not verified'
}

void test('named localhost previews expose lab controls and dismiss without closing the page', () => {
  const noFetch: typeof fetch = () => {
    throw new Error('Preview must not contact a device')
  }

  for (const origin of [
    'http://localhost:3210',
    'http://127.0.0.1:3210',
    'https://smart-tv-for-real-tho.localhost',
    'https://feature.smart-tv-for-real-tho.localhost:1355'
  ]) {
    const c = client(noFetch, origin + '/hud/?preview=1')
    assert.equal(c.elements['preview-controls']!.hidden, false)
    assert.equal(c.timers.size, 0)
    c.listeners['dismiss:click']!({})
    assert.equal(c.elements.hud!.style.opacity, '0')
    assert.equal(c.closed(), false)
  }

  for (const href of [
    'https://smart-tv-for-real-tho.localhost/hud/',
    'https://smart-tv-for-real-tho.localhost.attacker.example/?preview=1',
    'file:///media/developer/apps/usr/palm/applications/room/index.html?preview=1'
  ]) {
    const c = client(noFetch, href)
    assert.equal(c.elements['preview-controls']!.hidden, true)
    c.listeners['dismiss:click']!({})
    assert.equal(c.closed(), true)
  }
})

void test('live mirror polls only the local read-only feed and keeps the reference visible when TV is hidden', async () => {
  const calls: { url: string; init?: RequestInit }[] = []

  const c = client(async (url, init) => {
    calls.push({
      url:
        typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      init
    })

    return Response.json({
      ...frame,
      visual: 'speaking',
      motion: 'subtle',
      dismiss: true
    })
  }, 'https://smart-tv-for-real-tho.localhost/hud/?mirror=1')

  await flush()
  assert.equal(calls.length, 1)

  assert.equal(
    calls[0]!.url,
    'https://smart-tv-for-real-tho.localhost/api/display/frame'
  )

  assert.equal(calls[0]!.init?.method, undefined)
  assert.equal(new Headers(calls[0]!.init?.headers).has('Authorization'), false)
  assert.equal(c.elements.title!.textContent, frame.title)
  assert.equal(c.elements['preview-controls']!.hidden, true)
  assert.equal(c.closed(), false)
  c.listeners['dismiss:click']!({})
  assert.equal(c.elements.hud!.style.opacity, '')

  assert.deepEqual(
    [...c.timers.values()].map((x) => x.delay),
    [100]
  )

  // A synthetic launch event cannot redirect the mirror to another origin.
  c.listeners.webOSRelaunch!({
    detail: { url: 'https://example.com', token: params.token }
  })

  await flush()
  assert.equal(calls[1]!.url, calls[0]!.url)
})

void test('live mirror reports a failed feed and recovers without manual refresh', async () => {
  let online = false

  const c = client(async () => {
    if (!online) throw new Error('offline')
    return Response.json(frame)
  }, 'http://localhost:3210/hud/?mirror=1')

  await flush()
  assert.equal(c.elements.title!.textContent, 'Controller unavailable')
  online = true
  const [id, timer] = [...c.timers].find(([, x]) => x.delay === 100)!
  c.timers.delete(id)
  timer.run()
  await flush()
  assert.equal(c.elements.title!.textContent, frame.title)
})

void test('TV client refuses to send its token to public or credential-bearing URLs', async () => {
  let calls = 0

  const c = client(async () => {
    calls++
    return Response.json(frame)
  })

  for (const url of [
    'https://example.com/display/state',
    'http://user@192.168.1.2/display/state',
    'http://192.168.1.2/api/tool'
  ]) {
    c.listeners.webOSLaunch!({ detail: { ...params, url } })
    await flush()
  }

  assert.equal(calls, 0)
  assert.equal(c.elements.title!.textContent, 'Connection needed')
})

void test('TV client uses text content, preserves acceptance wording and stops on dismissal', async () => {
  let captured: RequestInit | undefined

  const c = client(async (_url, init) => {
    captured = init
    return Response.json(frame)
  })

  c.listeners.webOSLaunch!({ detail: params })
  await flush()
  assert.equal(c.elements.title!.textContent, frame.title)
  assert.equal(c.elements.message!.textContent, frame.message)
  assert.equal(captured?.credentials, 'omit')

  assert.equal(
    new Headers(captured?.headers).get('Authorization'),
    'Bearer ' + params.token
  )

  c.listeners['dismiss:click']!({})
  assert.ok(c.closed())
  assert.equal(c.timers.size, 0)
})

void test('late display response cannot overwrite a newer launch or revive a dismissed panel', async () => {
  let release!: (r: Response) => void
  let calls = 0

  const c = client(async () => {
    if (++calls === 1)
      return new Promise<Response>((r) => {
        release = r
      })

    return Response.json({ ...frame, title: 'New request' })
  })

  c.listeners.webOSLaunch!({ detail: params })
  c.listeners.webOSRelaunch!({ detail: params })
  await flush()
  release(Response.json({ ...frame, title: 'Old request' }))
  await flush()
  assert.equal(c.elements.title!.textContent, 'New request')
  c.listeners['dismiss:click']!({})
  c.listeners.webOSRelaunch!({ detail: params })
  assert.equal(calls, 2)
  assert.equal(c.timers.size, 0)
})

void test('feed dismissal closes the panel and stops polling without a device command', async () => {
  let calls = 0

  const c = client(async () => {
    calls++
    return Response.json({ ...frame, dismiss: true })
  })

  c.listeners.webOSLaunch!({ detail: params })
  await flush()
  assert.equal(c.closed(), true)
  assert.equal(calls, 1)
  assert.equal(c.timers.size, 0)
  assert.equal(c.elements.status!.textContent, 'Close requested')
})

void test('idle heartbeats do not extend panel expiry; fresh activity does', async () => {
  let visual = 'idle'
  let updatedAt = 100

  const c = client(async () =>
    Response.json({ ...frame, visual, updatedAt: ++updatedAt })
  )

  const timer = (delay: number) =>
    [...c.timers].find(([, value]) => value.delay === delay)!

  const poll = async () => {
    const [id, value] = timer(100)
    c.timers.delete(id)
    value.run()
    await flush()
  }

  c.listeners.webOSLaunch!({ detail: params })
  await flush()
  const initialExpiry = timer(300000)[0]
  await poll()
  assert.equal(timer(300000)[0], initialExpiry)
  visual = 'listening'
  await poll()
  const activeExpiry = timer(300000)[0]
  assert.notEqual(activeExpiry, initialExpiry)
  visual = 'idle'
  await poll()
  assert.equal(timer(300000)[0], activeExpiry)
  timer(300000)[1].run()
  assert.equal(c.closed(), true)
  assert.equal(c.timers.size, 0)
})
