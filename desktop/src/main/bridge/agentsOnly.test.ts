import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64, generateKey } from '@aries/bridge/channel'
import { formatPairingLink, parsePairingLink } from '@aries/bridge/links'
import { afterAll, describe, expect, it } from 'vitest'
import { AgentsGate } from './agentsOnly'
import { Bridge } from './bridge'

const dir = mkdtempSync(join(tmpdir(), 'aries-agents-test-'))
process.env.ARIES_DATA_DIR = dir
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const hello = JSON.stringify({
  type: 'hello',
  protocolVersion: 1,
  lent: 'someone-else',
  auth: { kind: 'localCredential', token: 'guess' },
  capabilities: { todo_interactive: true, compaction_status: true },
})
const info = (lent?: boolean) =>
  JSON.stringify({ type: 'session', message: { type: 'status', payload: { status: 'server_info', lent } } })
const ask = JSON.stringify({ type: 'session', message: { type: 'fetch_agents_request' } })

describe('a device paired only for the agents', () => {
  it('is named to the service by the bridge, whatever it says itself', () => {
    const [sent] = new AgentsGate('laptop', 'secret').fromDevice(hello)
    expect(JSON.parse(sent)).toEqual({
      type: 'hello',
      protocolVersion: 1,
      lent: 'laptop',
      auth: { kind: 'localCredential', token: 'secret' },
      capabilities: { compaction_status: true },
    })
  })

  it('is passed on only once the service holds to it', () => {
    const gate = new AgentsGate('laptop', 'secret')
    expect(gate.fromDevice(ask)).toEqual([])
    gate.fromDevice(hello)
    expect(gate.fromDevice(ask)).toEqual([])
    expect(gate.fromService(info(true))).toEqual({ device: info(true), service: [ask] })
    expect(gate.fromDevice(ask)).toEqual([ask])
    // Nothing the bridge answers itself, no second hello, no bytes.
    for (const type of ['aries_usage_request', 'aries_github_request', 'hello', 'aries_push_register'])
      expect(gate.fromDevice(JSON.stringify({ type }))).toEqual([])
    expect(gate.fromDevice(new Uint8Array([1]))).toEqual([])
    expect(gate.fromDevice('nonsense')).toEqual([])
  })

  it('is cut off from a service that would let it do everything', () => {
    for (const said of [info(), info(false), ask]) {
      const gate = new AgentsGate('laptop', 'secret')
      gate.fromDevice(hello)
      gate.fromDevice(ask)
      const { device, service, end } = gate.fromService(said)
      expect(JSON.parse(device!).type).toBe('hello.rejected')
      expect([service, end]).toEqual([[], true])
      expect(gate.fromDevice(ask)).toEqual([])
    }
  })
})

describe('what was paired before there were two kinds', () => {
  const file = join(dir, 'bridge.json')
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>

  it('stays as it was: keys, tokens and devices, which may do everything', async () => {
    const [priv, pub] = generateKey()
    const before = {
      private: b64(priv),
      public: b64(pub),
      token: 'qr-token',
      port: 0,
      devices: [
        { id: 'd1', name: 'iPhone', token: 't1', space: null, folder: null },
        { id: 'd2', name: 'Laptop', token: 't2', space: null, folder: '/Users/me/web' },
      ],
      spaceTokens: { '/spaces/lin': 'lin-token' },
      relayId: 'srv_aries_1',
      p2p: b64(priv),
      p2pRelay: null,
    }
    writeFileSync(file, JSON.stringify(before))
    const bridge = new Bridge({ host: '127.0.0.1', bonjour: false, pushEvery: 3_600_000 })
    expect(bridge.devices().map((d) => d.use)).toEqual(['all', 'all'])
    // The second kind is kept apart, where an Aries from before does not find it.
    const link = await bridge.agentsLink()
    expect(parsePairingLink(link!)?.use).toBe('agents')
    const { agentsDevices, ...rest } = read()
    expect(rest).toEqual(before)
    expect(agentsDevices).toHaveLength(1)
    // Its own link says nothing new.
    expect(await bridge.pairingLink()).not.toContain('use=')
    expect(new Bridge({ bonjour: false }).devices().map((d) => d.use)).toEqual(['all', 'all', 'agents'])
  })

  it('and a link from then opens everything, as it did', () => {
    const [, key] = generateKey()
    const link = formatPairingLink({ addrs: '10.0.0.2:61034', key, token: 't' }, null, 'Studio')
    expect(link).not.toContain('use')
    expect(parsePairingLink(link)?.use).toBe('all')
  })
})
