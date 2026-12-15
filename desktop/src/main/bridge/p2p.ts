// Peer to peer (iroh): a phone away from this Mac's LAN reaches the bridge
// directly when the two can punch through to each other, and through a
// relay for peer to peer when they cannot; Aries's relay stays the last
// resort. The endpoint is `aries-p2p` (crates/aries-p2p), a program run
// beside the bridge: it holds the key the bridge keeps (`bridge.json`'s
// `p2p`) and hands every session it is given to the bridge's loopback port
// for peer to peer, where the bridge serves it as it serves the LAN's (the
// same handshake, the same token).
//
// Its home is the relay for peer to peer the relay server set hosts (asked
// at its `/p2p`, again every five minutes, the program started anew when
// it changes), else Aries's own (`DEFAULT_P2P_RELAY`).

import { type ChildProcess, spawn } from 'node:child_process'
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import WebSocket from 'ws'
import { b64 } from '@aries/bridge/channel'

/** Aries's own relay for peer to peer, in China (`relay/p2p-setup.sh`). */
export const DEFAULT_P2P_RELAY = 'https://47.119.154.134:3443'

/** The DER an Ed25519 private key's 32 bytes go after, as PKCS #8. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex')

/** The endpoint id `secret` makes (its Ed25519 public key, in hex): what a pairing link's `p2p=` carries. */
export function idOf(secret: Uint8Array): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, secret]), format: 'der', type: 'pkcs8' })
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  return Buffer.from(jwk.x ?? '', 'base64url').toString('hex')
}

/** A new endpoint key, for a bridge that has none yet. */
export function newSecret(): Uint8Array {
  return new Uint8Array(randomBytes(32))
}

/**
 * The relay for peer to peer the relay server at `endpoint` hosts (its
 * `/p2p`): `null` when it hosts none (or is too old to say); `undefined`
 * when it does not answer now.
 */
export function hostedRelay(endpoint: string, tls: boolean, ms = 8000): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    let done = false
    const ws = new WebSocket(`${tls ? 'wss' : 'ws'}://${endpoint}/p2p`, { handshakeTimeout: ms })
    const finish = (v: string | null | undefined) => {
      if (done) return
      done = true
      clearTimeout(timer)
      ws.terminate()
      resolve(v)
    }
    const timer = setTimeout(() => finish(undefined), ms)
    ws.on('message', (data: WebSocket.RawData) => {
      try {
        const url = (JSON.parse(String(data)) as { url?: unknown }).url
        finish(typeof url === 'string' && url.startsWith('https://') ? url : null)
      } catch {
        finish(null)
      }
    })
    // Refused at the upgrade: a relay with no `/p2p`.
    ws.on('unexpected-response', () => finish(null))
    ws.on('error', () => finish(undefined))
    ws.on('close', () => finish(undefined))
  })
}

export interface P2pOptions {
  /** The `aries-p2p` program. */
  program: string
  secret: Uint8Array
  /** The bridge's loopback port for peer to peer. */
  port: number
  /** Where it is at home now; `undefined` once the relay server cannot be asked. */
  relay: () => Promise<string | null | undefined>
  /** The relay it is at home on, when that changes (kept with the bridge's file). */
  onRelay?: (relay: string) => void
  /** How long between two looks at the relay server (ms). */
  checkEvery?: number
}

/**
 * The endpoint, run while the bridge runs: started again when it stops
 * (waiting longer each time, up to five minutes) or its relay changes.
 */
export class P2pHost {
  private child: ChildProcess | null = null
  private stopped = false
  private wait = 2000
  private timer: ReturnType<typeof setTimeout> | null = null
  private check: ReturnType<typeof setInterval> | null = null
  private relayNow: string | null = null
  /** At home on its relay now: phones can find it. */
  online = false

  constructor(private readonly options: P2pOptions) {}

  start(fallback: string): void {
    this.relayNow = fallback
    void this.run()
    this.check = setInterval(() => void this.recheck(), this.options.checkEvery ?? 300_000)
    this.check.unref?.()
  }

  get relay(): string | null {
    return this.relayNow
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    if (this.check) clearInterval(this.check)
    this.child?.stdin?.end()
    this.child?.kill()
    this.child = null
  }

  private async run(): Promise<void> {
    if (this.stopped) return
    const asked = await this.options.relay()
    if (this.stopped) return
    if (asked !== undefined && asked !== this.relayNow) {
      this.relayNow = asked
      if (asked) this.options.onRelay?.(asked)
    }
    const args = ['host', String(this.options.port), ...(this.relayNow ? [this.relayNow] : [])]
    const child = spawn(this.options.program, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    child.stdin.write(`${b64(this.options.secret)}\n`)
    const started = Date.now()
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const v = JSON.parse(line) as { online?: unknown }
        if (v.online === true) {
          this.online = true
          this.wait = 2000
        }
      } catch {}
    })
    createInterface({ input: child.stderr }).on('line', (line) => console.warn(`peer to peer: ${line}`))
    child.on('error', (error) => console.warn(`peer to peer could not start: ${error.message}`))
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      this.online = false
      if (this.stopped) return
      // Ran a while: a hiccup, not a program that cannot start.
      if (Date.now() - started > 60_000) this.wait = 2000
      this.timer = setTimeout(() => void this.run(), this.wait)
      this.wait = Math.min(this.wait * 2, 300_000)
    })
  }

  /** The relay server says another relay now: the endpoint is started anew there. */
  private async recheck(): Promise<void> {
    const asked = await this.options.relay()
    if (this.stopped || asked === undefined || asked === this.relayNow) return
    console.warn('peer to peer: its relay changed')
    this.wait = 2000
    // Its exit starts it again, on the relay asked anew.
    this.child?.kill()
  }
}

/**
 * This Mac reaching other computers peer to peer, as a phone does: the
 * `aries-p2p dial` program, started on first use and again after it stops,
 * asked for a loopback port per computer.
 */
export class P2pDialer {
  private child: ChildProcess | null = null
  private next = 1
  private waiting = new Map<number, { resolve: (port: number) => void; reject: (error: Error) => void }>()
  /** When peer to peer last failed for each computer: the relay first for a while after. */
  private failed = new Map<string, number>()

  constructor(
    private readonly program: string,
    private readonly restMs = 600_000,
  ) {}

  private run(): ChildProcess {
    if (this.child) return this.child
    const child = spawn(this.program, ['dial'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    createInterface({ input: child.stdout! }).on('line', (line) => {
      try {
        const v = JSON.parse(line) as { n?: unknown; port?: unknown; error?: unknown }
        const w = typeof v.n === 'number' ? this.waiting.get(v.n) : undefined
        if (!w) return
        this.waiting.delete(v.n as number)
        if (typeof v.port === 'number') w.resolve(v.port)
        else w.reject(new Error(typeof v.error === 'string' ? v.error : 'Peer to peer did not answer'))
      } catch {}
    })
    createInterface({ input: child.stderr! }).on('line', (line) => console.warn(`peer to peer: ${line}`))
    const gone = (why: string) => {
      if (this.child !== child) return
      this.child = null
      for (const w of this.waiting.values()) w.reject(new Error(why))
      this.waiting.clear()
    }
    child.on('error', (error) => gone(`Peer to peer could not start: ${error.message}`))
    child.on('exit', () => gone('Peer to peer stopped'))
    return child
  }

  private tell(v: Record<string, unknown>): void {
    this.run().stdin?.write(`${JSON.stringify(v)}\n`)
  }

  /** A loopback `host:port` whose connections reach the computer `id` peer to peer; throws when it is not reached within `ms`. */
  forward(id: string, relay: string | null, ms: number): Promise<string> {
    const n = this.next++
    return new Promise<number>((resolve, reject) => {
      // A little longer than the program's own bound: its answer comes first.
      const timer = setTimeout(() => {
        if (this.waiting.delete(n)) reject(new Error('The computer did not answer peer to peer'))
      }, ms + 2000)
      this.waiting.set(n, {
        resolve: (port) => {
          clearTimeout(timer)
          resolve(port)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.tell({ op: 'forward', n, id, relay, ms })
    }).then((port) => `127.0.0.1:${port}`)
  }

  warm(relay: string | null): void {
    this.tell({ op: 'warm', relay })
  }

  /** The network changed, or the Mac woke: made anew on fresh sockets, and tried again at once. */
  networkChanged(): void {
    this.failed.clear()
    if (this.child) this.tell({ op: 'network_changed' })
  }

  failedFor(id: string): void {
    if (!this.resting(id)) this.failed.set(id, Date.now())
  }

  resting(id: string): boolean {
    return Date.now() - (this.failed.get(id) ?? -Infinity) < this.restMs
  }

  stop(): void {
    this.child?.stdin?.end()
    this.child?.kill()
    this.child = null
  }
}
