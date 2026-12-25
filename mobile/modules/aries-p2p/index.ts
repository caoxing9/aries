import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  forward(id: string, relay: string | null, ms: number): Promise<string>
  warm(relay: string | null): void
  networkChanged(): void
}

const native = requireOptionalNativeModule<Native>('AriesP2p')

export interface P2p {
  forward(id: string, relay: string | null, ms: number): Promise<number>
  warm(relay: string | null): void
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
