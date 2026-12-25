import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  addHost,
  hostLabel,
  isTrusted,
  loadHosts,
  removeHost,
  resetHostsCache,
  slug,
  spaceHomeOf,
  trustHost,
} from './hosts'
import { PushRecord, resetPushCache, syncServices } from './push'
import { wsUrl } from './remote'

const dir = mkdtempSync(join(tmpdir(), 'aries-hosts-test-'))
process.env.ARIES_DATA_DIR = dir
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const profile = (name: string, url: string) => ({ id: 'h', name, url, password: null })

describe('saved hosts', () => {
  it('are called by their name, else by the address, never a link’s secrets', () => {
    expect(hostLabel(profile('Studio Mac', 'ws://10.0.0.2:6767/ws'))).toBe('Studio Mac')
    expect(hostLabel(profile('', 'ws://10.0.0.2:6767/ws'))).toBe('10.0.0.2')
    expect(
      hostLabel(profile('aries://pair?lan=10.0.0.9:6100&token=x', 'aries://pair?lan=10.0.0.9:6100&lanKey=k&token=x')),
    ).toBe('10.0.0.9')
    expect(hostLabel(profile('', 'https://app.paseo.sh/#offer=abc'))).toBe('Remote host')
    expect(spaceHomeOf('space:/Users/me/.aries/spaces/lin')).toBe('/Users/me/.aries/spaces/lin')
    expect(slug("Lin's Space")).toBe('lin-s-space')
    expect(slug('林')).toMatch(/^space-/)
  })

  it('read and write hosts.json with isolated in-memory caching', () => {
    resetHostsCache()
    writeFileSync(
      join(dir, 'hosts.json'),
      JSON.stringify({
        current: 'host_a',
        hosts: [{ id: 'host_a', name: 'Studio', url: '10.0.0.2:6767', password: 'pw' }],
      }),
    )
    const first = loadHosts()
    expect(first).toEqual({
      current: 'host_a',
      hosts: [{ id: 'host_a', name: 'Studio', url: '10.0.0.2:6767', password: 'pw' }],
    })
    first.hosts[0].name = 'Mutated'
    expect(loadHosts().hosts[0].name).toBe('Studio')

    const added = addHost(
      '',
      'aries://pair?lan=10.0.0.3:1&lanKey=BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU%3D&token=t&name=Lin%27s%20Mac',
      '',
    )
    expect(added.name).toBe("Lin's Mac")
    const file = JSON.parse(readFileSync(join(dir, 'hosts.json'), 'utf8'))
    expect(file.current).toBe(added.id)
    expect(file.hosts[1]).toEqual({ id: added.id, name: "Lin's Mac", url: added.url, password: null })
    removeHost(added.id)
    expect(loadHosts().current).toBeNull()
  })

  it('trust a computer paired for its agents in the app, and one from an opened link only once told', () => {
    const link = 'aries://pair?lan=10.0.0.3:1&lanKey=BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU%3D&token=t'
    const [lender, other] = [addHost('Mini', `${link}&use=agents`, ''), addHost('Studio', link, '')]
    expect(isTrusted(lender.id)).toBe(false)
    trustHost(lender.id, true)
    trustHost(other.id, true)
    expect([isTrusted(lender.id), isTrusted(other.id)]).toEqual([true, false])
    trustHost(lender.id, false)
    expect(isTrusted(lender.id)).toBe(false)
    trustHost(lender.id, true)
    removeHost(lender.id)
    expect(isTrusted(addHost('Mini', lender.url, '').id)).toBe(false)
    const paired = addHost('Mini', lender.url, '', true)
    expect(isTrusted(paired.id)).toBe(true)
    trustHost(paired.id, false)
    expect(isTrusted(paired.id)).toBe(false)
    expect(isTrusted(addHost('Studio', link, '', true).id)).toBe(false)
  })

  it('addresses become WebSocket URLs', () => {
    expect(wsUrl('10.0.0.2:6767')).toBe('ws://10.0.0.2:6767/ws')
    expect(wsUrl('https://mac.tail.ts.net/')).toBe('wss://mac.tail.ts.net/ws')
    expect(wsUrl('wss://x/y')).toBe('wss://x/y')
  })
})

describe('push', () => {
  it('names each space at the gateway after the computer', () => {
    const r = new PushRecord()
    r.id = 'abc'
    expect(r.spaceId(null)).toBe('abc')
    expect(r.spaceId('/Users/me/.aries/spaces/lin')).toMatch(/^abc-[0-9a-f]{16}$/)
  })

  it('syncs push service files asynchronously and skips disk work when idle with zero devices', async () => {
    resetPushCache()
    const home = join(dir, 'service-push')
    const written = new Set<string>()
    expect(await syncServices(null, ['tok'], null, () => home, written)).toEqual([])
    expect(existsSync(join(home, 'push.json'))).toBe(false)
    expect(await syncServices(null, ['tok'], null, () => home, written)).toEqual([])
    expect(written.size).toBe(0)
  })
})
