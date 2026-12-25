import { type ChildProcess, spawn } from 'node:child_process'
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { createInterface, type Interface } from 'node:readline'
import WebSocket from 'ws'
import { b64 } from '@aries/bridge/channel'

export const DEFAULT_P2P_RELAY = 'https://47.119.154.134:3443'

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex')

export function idOf(secret: Uint8Array): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, secret]), format: 'der', type: 'pkcs8' })
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  return Buffer.from(jwk.x ?? '', 'base64url').toString('hex')
}

export function newSecret(): Uint8Array {
  return new Uint8Array(randomBytes(32))
}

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
    ws.on('unexpected-response', () => finish(null))
    ws.on('error', () => finish(undefined))
    ws.on('close', () => finish(undefined))
  })
}

export interface P2pOptions {
  program: string
  secret: Uint8Array
  port: number
  relay: () => Promise<string | null | undefined>
  onRelay?: (relay: string) => void
  checkEvery?: number
}

export class P2pHost {
  private child: ChildProcess | null = null
  private readers: Interface[] = []
  private stopped = false
  private rechecking = false
  private wait = 2000
  private timer: ReturnType<typeof setTimeout> | null = null
  private check: ReturnType<typeof setInterval> | null = null
  private relayNow: string | null = null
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
    this.closeReaders()
    this.child?.stdin?.end()
    this.child?.kill()
    this.child = null
  }

  private closeReaders(): void {
    for (const r of this.readers.splice(0)) r.close()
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
    child.stdin.on('error', () => {})
    if (!child.stdin.destroyed && child.stdin.writable) {
      try {
        child.stdin.write(`${b64(this.options.secret)}\n`)
      } catch {}
    }
    const started = Date.now()
    const outRl = createInterface({ input: child.stdout })
    const errRl = createInterface({ input: child.stderr })
    this.readers = [outRl, errRl]
    outRl.on('line', (line) => {
      try {
        const v = JSON.parse(line) as { online?: unknown }
        if (v.online === true) {
          this.online = true
          this.wait = 2000
        }
      } catch {}
    })
    errRl.on('line', (line) => console.warn(`peer to peer: ${line}`))
    child.on('error', (error) => console.warn(`peer to peer could not start: ${error.message}`))
    child.on('exit', () => {
      outRl.close()
      errRl.close()
      if (this.child !== child) return
      this.child = null
      this.readers = []
      this.online = false
      if (this.stopped) return
      if (Date.now() - started > 60_000) this.wait = 2000
      this.timer = setTimeout(() => void this.run(), this.wait)
      this.wait = Math.min(this.wait * 2, 300_000)
    })
  }

  private async recheck(): Promise<void> {
    if (this.stopped || this.rechecking) return
    this.rechecking = true
    try {
      const asked = await this.options.relay()
      if (this.stopped || asked === undefined || asked === this.relayNow) return
      console.warn('peer to peer: its relay changed')
      this.wait = 2000
      this.child?.kill()
    } finally {
      this.rechecking = false
    }
  }
}

export class P2pDialer {
  private child: ChildProcess | null = null
  private readers: Interface[] = []
  private next = 1
  private waiting = new Map<number, { resolve: (port: number) => void; reject: (error: Error) => void }>()
  private failed = new Map<string, number>()

  constructor(
    private readonly program: string,
    private readonly restMs = 600_000,
  ) {}

  private rejectAll(why: string): void {
    const entries = [...this.waiting.values()]
    this.waiting.clear()
    for (const w of entries) w.reject(new Error(why))
  }

  private run(): ChildProcess {
    if (this.child) return this.child
    const child = spawn(this.program, ['dial'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    child.stdin?.on('error', () => {})
    const outRl = createInterface({ input: child.stdout! })
    const errRl = createInterface({ input: child.stderr! })
    this.readers = [outRl, errRl]
    outRl.on('line', (line) => {
      try {
        const v = JSON.parse(line) as { n?: unknown; port?: unknown; error?: unknown }
        const w = typeof v.n === 'number' ? this.waiting.get(v.n) : undefined
        if (!w) return
        this.waiting.delete(v.n as number)
        if (typeof v.port === 'number') w.resolve(v.port)
        else w.reject(new Error(typeof v.error === 'string' ? v.error : 'Peer to peer did not answer'))
      } catch {}
    })
    errRl.on('line', (line) => console.warn(`peer to peer: ${line}`))
    const gone = (why: string) => {
      outRl.close()
      errRl.close()
      if (this.child !== child) return
      this.child = null
      this.readers = []
      this.rejectAll(why)
    }
    child.on('error', (error) => gone(`Peer to peer could not start: ${error.message}`))
    child.on('exit', () => gone('Peer to peer stopped'))
    return child
  }

  private tell(v: Record<string, unknown>): void {
    const stdin = this.run().stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return
    try {
      stdin.write(`${JSON.stringify(v)}\n`)
    } catch {}
  }

  forward(id: string, relay: string | null, ms: number): Promise<string> {
    const n = this.next++
    return new Promise<number>((resolve, reject) => {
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
    for (const r of this.readers.splice(0)) r.close()
    const current = this.child
    this.child = null
    this.rejectAll('Peer to peer stopped')
    current?.stdin?.end()
    current?.kill()
  }
}
