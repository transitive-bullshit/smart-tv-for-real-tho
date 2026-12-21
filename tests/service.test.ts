import assert from 'node:assert/strict'
import type { NetworkInterfaceInfo } from 'node:os'
import { test } from 'node:test'
import {
  findDisplayHost,
  launchAgent,
  listenerCandidates
} from '../scripts/service.js'

function ipv4(
  address: string,
  netmask: string,
  internal = false
): NetworkInterfaceInfo {
  return {
    address,
    netmask,
    family: 'IPv4',
    internal,
    mac: '00:00:00:00:00:00',
    cidr: null
  }
}

await test('TV feed chooses the current LAN subnet and excludes loopback and public interfaces', () => {
  const interfaces = {
    lo0: [ipv4('127.0.0.1', '255.0.0.0', true)],
    en1: [ipv4('192.168.1.169', '255.255.255.0')],
    en0: [ipv4('192.168.0.136', '255.255.255.0')]
  }

  assert.equal(findDisplayHost('192.168.0.217', interfaces), '192.168.0.136')
  assert.equal(findDisplayHost('192.168.2.217', interfaces), undefined)

  assert.equal(
    findDisplayHost('8.8.8.8', { en0: [ipv4('8.8.8.9', '255.255.255.0')] }),
    undefined
  )
})

await test('TV feed uses the interface netmask for wider and narrower private networks', () => {
  assert.equal(
    findDisplayHost('10.1.2.217', { en0: [ipv4('10.1.3.20', '255.255.0.0')] }),
    '10.1.3.20'
  )

  assert.equal(
    findDisplayHost('172.16.0.217', {
      en0: [ipv4('172.16.0.136', '255.255.255.128')]
    }),
    '172.16.0.136'
  )

  assert.equal(
    findDisplayHost('172.16.0.117', {
      en0: [ipv4('172.16.0.136', '255.255.255.128')]
    }),
    undefined
  )
})

await test('TV feed follows the routed interface when a VPN subnet overlaps the LAN', () => {
  const interfaces = {
    utun9: [ipv4('192.168.0.2', '255.255.255.0')],
    en0: [ipv4('192.168.0.136', '255.255.255.0')]
  }

  assert.equal(
    findDisplayHost('192.168.0.217', interfaces, 'en0'),
    '192.168.0.136'
  )

  assert.equal(
    findDisplayHost('192.168.0.217', interfaces, 'utun9'),
    '192.168.0.2'
  )

  assert.equal(
    findDisplayHost('192.168.0.217', interfaces, 'missing'),
    undefined
  )

  assert.equal(
    findDisplayHost(
      '10.0.0.217',
      { en0: [ipv4('192.168.0.136', '255.255.255.0')] },
      'en0'
    ),
    '192.168.0.136'
  )
})

await test('duplicate-controller discovery includes Portless ports and ignores unrelated listeners', () => {
  assert.deepEqual(
    listenerCandidates(
      'p123\ncnode\nf4\nn127.0.0.1:54321\nf5\nn[::1]:54321\np456\ncOtherApp\nn127.0.0.1:3210\np789\ncnode\nn192.168.0.136:3212\n'
    ),
    [
      { pid: '123', command: 'node', ports: [54321, 54321] },
      { pid: '789', command: 'node', ports: [] }
    ]
  )
})

await test('launch agent preserves spaced executable arguments and enables login and exit recovery', () => {
  const plist = launchAgent(
    '/Users/Owner & Friend/node',
    '/opt/bin:/Users/Owner & Friend/bin',
    4321
  )

  assert.match(plist, /<string>\/Users\/Owner &amp; Friend\/node<\/string>/)
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/)
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/)
  assert.match(plist, /<string>run<\/string>/)
  assert.match(plist, /<key>PORT<\/key><string>4321<\/string>/)
  assert.doesNotMatch(plist, /watch|OPENAI_API_KEY|YOUTUBE_API_KEY/)
})
