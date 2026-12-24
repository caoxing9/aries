import { x25519 } from '@noble/curves/ed25519.js'
import { describe, expect, it } from 'vitest'
import { respond } from './channel'
import { connectHost, type HostEnv, onLan } from './host'
import { formatPairingLink, formatRelayOffer } from './links'
import type { WebSocketLike } from './socket'

const key = new Uint8Array(32).fill(3)
const lan = { addrs: '192.168.1.9:61034', key, token: 'tok' }
const offer = formatRelayOffer('srv_aries_1', key, 'relay.example:8443', false)
const id = 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c'

/** A WebSocket that fails at once: no path answers. */
function failing(): WebSocketLike {
  const ws: WebSocketLike = {
    binaryType: '',
    readyState: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send() {},
    close() {},
  }
  setTimeout(() => ws.onerror?.({}), 0)
  return ws
}

/** The paths connectHost tries, in order, away from the LAN with nothing answering. */
async function tried(resting: boolean, link: string, prefer?: 'p2p' | 'relay'): Promise<string[]> {
  const order: string[] = []
  const env: HostEnv = {
    webSocket: (url) => {
      order.push(url.includes('role=client') ? 'relay' : `ws ${url}`)
      return failing()
    },
    deviceName: () => 'Phone',
    reachable: async () => false,
    p2p: async () => {
      order.push('p2p')
      throw new Error('not reached')
    },
    p2pResting: () => resting,
  }
  await expect(connectHost(env, link, { skipLan: true, prefer })).rejects.toThrow()
  return order
}

describe('connectHost away from the LAN', () => {
  const link = formatPairingLink(lan, offer, null, { id, relay: 'https://1.2.3.4:3443' })

  it('tries peer to peer, then the relay', async () => {
    expect(await tried(false, link)).toEqual(['p2p', 'relay'])
  })

  it('tries the relay first once peer to peer failed a moment ago, and peer to peer all the same', async () => {
    expect(await tried(true, link)).toEqual(['relay', 'p2p'])
  })

  it('still tries peer to peer while resting when the link has no relay', async () => {
    expect(await tried(true, formatPairingLink(lan, null, null, { id, relay: null }))).toEqual(['p2p'])
  })

  it('tries the relay first when that is preferred, and peer to peer after it', async () => {
    expect(await tried(false, link, 'relay')).toEqual(['relay', 'p2p'])
    expect(await tried(false, link, 'p2p')).toEqual(['p2p', 'relay'])
  })

  it('tries peer to peer when the relay is preferred but the link has none', async () => {
    expect(await tried(false, formatPairingLink(lan, null, null, { id, relay: null }), 'relay')).toEqual(['p2p'])
  })
})

describe('the bridge on the LAN', () => {
  const secret = new Uint8Array(32).fill(7)
  const held = x25519.getPublicKey(secret)
  const other = new Uint8Array(32).fill(9)

  /** A network where every address takes a connection (a proxy's TUN mode), and only `bridges` answer, each with its key. */
  function network(bridges: Record<string, Uint8Array>) {
    const opened: string[] = []
    const closed: string[] = []
    const env: HostEnv = {
      webSocket: (url) => {
        const addr = url.slice('ws://'.length, -'/ws'.length)
        opened.push(addr)
        const ws = { ...failing(), readyState: 0 } as { -readonly [K in keyof WebSocketLike]: WebSocketLike[K] }
        ws.onerror = null
        ws.close = () => {
          ws.readyState = 3
          closed.push(addr)
          ws.onclose?.({})
        }
        const mine = bridges[addr]
        if (mine) {
          ws.send = (data) => {
            try {
              const { ready } = respond(mine, data as string, { deflate: false })
              setTimeout(() => ws.onmessage?.({ data: ready }), 0)
            } catch {}
          }
          setTimeout(() => {
            ws.readyState = 1
            ws.onopen?.({})
          }, 0)
        }
        return ws
      },
      deviceName: () => 'Mac',
      reachable: async () => true,
    }
    return { env, opened, closed }
  }

  it('is not an address that only takes a connection', async () => {
    const { env, closed } = network({})
    expect(await onLan(env, '192.168.0.117:58770', held)).toBe(false)
    expect(closed).toEqual(['192.168.0.117:58770'])
  })

  it('is not another computer at the address', async () => {
    const { env } = network({ '192.168.0.117:58770': other })
    expect(await onLan(env, '192.168.0.117:58770', held)).toBe(false)
  })

  it('is the one that holds the key, and the look at it is closed', async () => {
    const { env, closed } = network({ '192.168.0.117:58770': secret })
    expect(await onLan(env, '192.168.0.117:58770', held)).toBe(true)
    expect(closed).toEqual(['192.168.0.117:58770'])
  })

  it('is connected to where it answers, past an address that does not, over the one socket', async () => {
    const { env, opened, closed } = network({ '10.0.0.2:2': secret })
    const link = formatPairingLink({ addrs: '10.0.0.1:1,10.0.0.2:2', key: held, token: 'tok' }, null)
    const upstream = await connectHost(env, link)
    expect(upstream.via).toBe('lan')
    expect(opened).toEqual(['10.0.0.1:1', '10.0.0.2:2'])
    expect(closed).toEqual([])
    upstream.close()
  })
})
