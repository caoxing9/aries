// Peer to peer to a paired computer (iroh, `crates/aries-p2p`): QUIC with
// hole punching, through a relay for peer to peer when it cannot be direct.
// `forward` reaches the computer and gives a loopback port whose every
// connection is a session with its bridge: the app opens its WebSocket
// there as it does on the LAN. Missing (Expo Go, a build without it):
// `null`, and the app keeps the LAN and the relay.

import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  /** `{"port": n}` or `{"error": "…"}`. */
  forward(id: string, relay: string | null, ms: number): Promise<string>
  warm(relay: string | null): void
  networkChanged(): void
}

const native = requireOptionalNativeModule<Native>('AriesP2p')

export interface P2p {
  /** The loopback port for the computer whose endpoint is `id` (found through `relay`), reached within `ms`. */
  forward(id: string, relay: string | null, ms: number): Promise<number>
  /** The endpoint on `relay` made now, ahead of the first `forward`. */
  warm(relay: string | null): void
  /** The phone's network changed, or the app is back from the background: its endpoint is made anew. */
  networkChanged(): void
}

export const p2p: P2p | null = native
  ? {
      async forward(id, relay, ms) {
        const answer = JSON.parse(await native.forward(id, relay, ms)) as { port?: unknown; error?: unknown }
        if (typeof answer.port === 'number') return answer.port
        throw new Error(typeof answer.error === 'string' ? answer.error : 'Peer to peer failed')
      },
      warm: (relay) => native.warm(relay),
      networkChanged: () => native.networkChanged(),
    }
  : null
