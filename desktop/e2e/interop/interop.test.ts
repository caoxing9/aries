// The Electron app's bridge, relay and push against the earlier phone app's
// Rust code (`aries-interop`: its `relay.rs` as it was, `crates/aries-push`),
// wire to wire:
//
// - a phone (Rust) pairs with the bridge (TypeScript), lists projects of a
//   real `aries-service` through it, over the LAN and through a local
//   `aries-relay`, registers for push, and is cut off when revoked;
// - this app's client (TypeScript) reaches a Mac's bridge (Rust), and an old
//   daemon on the legacy box channel;
// - pairing links and push's sealed values and files read the same both ways.
//
// Everything runs in a throwaway home: its own service, relay and data
// folder. Nothing of the real `~/.aries`, `~/.paseo` or any relay is used.

import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..')
const INTEROP = join(here, 'target', 'debug', 'aries-interop')
const RELAY = join(repo, 'relay', 'target', 'debug', 'aries-relay')
const SERVICE = join(repo, 'target', 'debug', 'aries-service')

for (const [what, path] of [
  ['aries-interop (cargo build --manifest-path e2e/interop/Cargo.toml)', INTEROP],
  ['aries-relay (cargo build --manifest-path ../relay/Cargo.toml)', RELAY],
  ['aries-service (cargo build -p aries-service)', SERVICE],
]) {
  if (!existsSync(path)) throw new Error(`Build ${what} first: ${path}`)
}

// A home of its own, before anything reads where Aries keeps its files.
const root = mkdtempSync(join(tmpdir(), 'aries-interop-'))
const home = join(root, 'home')
const serviceHome = join(home, '.aries', 'service')
const project = join(home, 'proj-a')
mkdirSync(serviceHome, { recursive: true })
mkdirSync(project, { recursive: true })
process.env.HOME = home
process.env.ARIES_DATA_DIR = join(home, '.aries')
process.env.ARIES_SERVICE_HOME = serviceHome

const { b64 } = await import('@aries/bridge/channel')
const { Bridge } = await import('../../src/main/bridge/bridge')
const { discoverIn } = await import('../../src/main/bridge/config')
const { formatPairingLink, parsePairingLink, formatRelayOffer } = await import('@aries/bridge/links')
const { DEFAULT_P2P_RELAY, idOf } = await import('../../src/main/bridge/p2p')
const { connectHost: connectHostShared } = await import('@aries/bridge/host')
const { withP2p } = await import('@aries/bridge/links')
type HostEnv = import('@aries/bridge/host').HostEnv
type WebSocketLike = import('@aries/bridge/socket').WebSocketLike
const { PushRecord, open, seal } = await import('../../src/main/bridge/push')
const { connectHost, handshake, RemoteProxy, requestPair } = await import('../../src/main/bridge/remote')
const { Socket } = await import('../../src/main/bridge/socket')
const nacl = (await import('tweetnacl')).default

type Line = Record<string, unknown> & { event: string }

/** Runs `aries-interop`, its JSON lines as they come. */
function interop(...args: string[]) {
  const child = spawn(INTEROP, args, { env: { ...process.env, RUST_BACKTRACE: '1' } })
  const lines: Line[] = []
  const waiters: { want: (l: Line) => boolean; resolve: (l: Line) => void }[] = []
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  createInterface({ input: child.stdout }).on('line', (text) => {
    let line: Line
    try {
      line = JSON.parse(text) as Line
    } catch {
      return
    }
    lines.push(line)
    for (const w of [...waiters]) {
      if (w.want(line)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.resolve(line)
      }
    }
  })
  const exited = new Promise<number>((resolve) => child.on('exit', (code) => resolve(code ?? -1)))
  return {
    child,
    lines,
    exited,
    stderr: () => stderr,
    /** The first line (seen or to come) that is `event`. */
    next(event: string, ms = 30_000): Promise<Line> {
      const seen = lines.find((l) => l.event === event)
      if (seen) return Promise.resolve(seen)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no ${event} from aries-interop ${args[0]}: ${JSON.stringify(lines)} ${stderr}`)),
          ms,
        )
        waiters.push({
          want: (l) => l.event === event || l.event === 'error',
          resolve: (l) => {
            clearTimeout(timer)
            if (l.event === 'error' && event !== 'error')
              reject(new Error(`aries-interop ${args[0]}: ${String(l.error)}`))
            else resolve(l)
          },
        })
      })
    },
    /** Runs to the end: every line. */
    async all(): Promise<Line[]> {
      await exited
      return lines
    },
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 50))
  }
}

let relayProcess: ChildProcess
let serviceProcess: ChildProcess
let relayPort: number
let realProject: string
let bridge: InstanceType<typeof Bridge>
const events: { type: string; [k: string]: unknown }[] = []

/** A request straight to the service, as the app makes it. */
async function serviceRequest(type: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const { url, credential } = discoverIn(serviceHome)
  const ws = new WebSocket(url)
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type} timed out`)), 20_000)
    ws.on('open', () => {
      ws.send(
        JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: credential } }),
      )
      ws.send(JSON.stringify({ type: 'session', message: { ...body, type, requestId } }))
    })
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data))
      if (frame.message?.payload?.requestId !== requestId) return
      clearTimeout(timer)
      ws.close()
      resolve(frame.message.payload)
    })
    ws.on('error', reject)
  })
}

beforeAll(async () => {
  // A relay of its own, on loopback.
  relayPort = await freePort()
  relayProcess = spawn(RELAY, [`127.0.0.1:${relayPort}`], {
    env: { ...process.env, RELAY_STATE_DIR: join(root, 'relay') },
    stdio: 'ignore',
  })
  writeFileSync(
    join(serviceHome, 'config.json'),
    JSON.stringify({ daemon: { relay: { endpoint: `127.0.0.1:${relayPort}`, useTls: false } } }),
  )
  // The service, in the throwaway home (its HOME too: it adopts what it finds there).
  serviceProcess = spawn(SERVICE, ['daemon', 'run', '--home', serviceHome], {
    env: { PATH: '/usr/bin:/bin', HOME: home, ARIES_SERVICE_LISTEN: '127.0.0.1:0' },
    stdio: 'ignore',
  })
  await until(
    () => existsSync(join(serviceHome, 'aries.pid')) && existsSync(join(serviceHome, 'local-credential')),
    20_000,
  )
  writeFileSync(join(project, 'README.md'), '# A\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.email=t@aries', '-c', 'user.name=t', 'commit', '-qm', 'init')
  await serviceRequest('project.add.request', { cwd: project })
  realProject = realpathSync(project)

  // What stands for `aries-p2p` (crates/aries-p2p has its own tests): it
  // says what it was started with, and stays until its input ends.
  const p2pProgram = join(root, 'aries-p2p')
  writeFileSync(
    p2pProgram,
    `#!/bin/sh\necho "$@" > "${root}/p2p-args"\nIFS= read -r key\necho "$key" > "${root}/p2p-key"\necho '{"online":true}'\ncat >/dev/null\n`,
  )
  chmodSync(p2pProgram, 0o755)
  bridge = new Bridge({
    host: '127.0.0.1',
    bonjour: false,
    pushEvery: 300,
    silenceMs: 4000,
    refusedMs: 1500,
    p2pProgram,
  })
  // Each event with the connections as they were then.
  bridge.on('event', (e) => events.push({ ...e, connections: bridge.connections() } as never))
  await bridge.start()
  // At the relay (its control socket), before a phone comes there.
  await new Promise((r) => setTimeout(r, 600))
})

afterAll(async () => {
  await bridge?.stop()
  serviceProcess?.kill()
  relayProcess?.kill()
  await new Promise((r) => setTimeout(r, 200))
  rmSync(root, { recursive: true, force: true })
})

const bridgeFile = () => JSON.parse(readFileSync(join(home, '.aries', 'bridge.json'), 'utf8'))

describe('a phone (Rust) through this bridge', () => {
  it('lists the projects over the LAN, registers for push, and is listed while it stays', async () => {
    const link = (await bridge.pairingLink())!
    const phone = interop('phone', link, 'lan', 'Interop Phone')
    const secured = await phone.next('secured')
    expect(secured.protected).toBe(true)
    await until(() => events.some((e) => e.type === 'connected' && e.device === 'Interop Phone'))
    expect(events.find((e) => e.type === 'connected' && e.device === 'Interop Phone')?.connections).toMatchObject([
      { device: 'Interop Phone', deviceId: null, relayed: false },
    ])
    const lines = await phone.all()
    const of = (event: string) => lines.find((l) => l.event === event) as Record<string, any>
    expect(of('server_info').hostname).toBeTruthy()
    expect(of('projects').type).toBe('project.list.response')
    expect(of('projects').payload.projects.map((p: { projectRootPath: string }) => p.projectRootPath)).toEqual([
      realProject,
    ])
    expect(of('push_info').info).toEqual({
      type: 'aries_push_info',
      gateway: `127.0.0.1:${relayPort}`,
      tls: false,
      id: PushRecord.load().id,
    })
    expect(of('pictures').answer).toMatchObject({ type: 'aries_pictures', messageId: 'm-none', pictures: [] })
    expect(of('pong').frame).toMatchObject({ type: 'pong' })
    expect(of('done')).toBeTruthy()
    await until(() => bridge.connections().length === 0)
  })

  it('writes push for the service as the Rust side reads it', async () => {
    const qr = bridgeFile().token as string
    bridge.syncPushes()
    const read = await interop('push-read', serviceHome, join(home, '.aries', 'push.json'), '').next('push')
    const service = read.service as Record<string, any>
    expect(service.devices).toEqual([
      {
        token: 'a1b2c3',
        env: 'development',
        app: '',
        lang: 'en',
        // An app that names no icon (an older one's), and no subtasks' turns.
        icon: '',
        hide: false,
        pairing: qr,
        space: null,
        events: { finished: false, permission: true, attention: true, usage: true, workers: false },
        activity: { start: '', live: '' },
      },
    ])
    expect(service.secret).toBe(bridgeFile().private)
    expect(service.tokens).toContain(qr)
    expect(service.gateway).toBe(`127.0.0.1:${relayPort}`)
    expect(service.id).toBe(read.spaceId)
    expect(read.record).toEqual(PushRecord.load().toJson())
    // Another space's id at the gateway, as the Rust side makes it.
    const spaced = await interop(
      'push-read',
      serviceHome,
      join(home, '.aries', 'push.json'),
      '/Users/me/.aries/spaces/lin',
    ).next('push')
    expect(spaced.spaceId).toBe(PushRecord.load().spaceId('/Users/me/.aries/spaces/lin'))
  })

  it('a device that forgot this computer (the service says so) comes off the push list', async () => {
    const qr = bridgeFile().token as string
    writeFileSync(join(serviceHome, 'push-forgotten.json'), JSON.stringify([{ device: 'dev-interop', pairing: qr }]))
    bridge.syncPushes()
    expect(PushRecord.load().devices).toEqual([])
    expect(existsSync(join(serviceHome, 'push-forgotten.json'))).toBe(false)
    expect(existsSync(join(serviceHome, 'push.json'))).toBe(false)
  })

  it('lists the projects through the relay', async () => {
    const link = (await bridge.pairingLink())!
    expect(parsePairingLink(link)?.relay?.endpoint).toBe(`127.0.0.1:${relayPort}`)
    const phone = interop('phone', link, 'relay', 'Away Phone')
    const lines = await phone.all()
    const came = events.find((e) => e.type === 'connected' && e.device === 'Away Phone')
    expect(
      (came?.connections as { device: string; relayed: boolean }[] | undefined)?.find((c) => c.device === 'Away Phone')
        ?.relayed,
    ).toBe(true)
    expect(lines.find((l) => l.event === 'projects')).toMatchObject({
      payload: { projects: [{ projectRootPath: realProject }] },
    })
    expect(lines.at(-1)?.event).toBe('done')
  })

  it('pairs on the LAN once allowed here, both showing one code; is kept to a folder; is cut off when revoked', async () => {
    const asking = interop('pair', `127.0.0.1:${bridge.port}`, b64(bridge.publicKey), 'Test Phone')
    const code = (await asking.next('code')).code
    await until(() => events.some((e) => e.type === 'pairRequest'))
    const request = events.find((e) => e.type === 'pairRequest')!
    expect(request.code).toBe(code)
    expect(request.device).toBe('Test Phone')
    bridge.answerPairing(request.id as number, { relay: bridge.relayOffer(), space: null, name: 'Interop Mac' })
    const answer = (await asking.next('answer')).answer as Record<string, string>
    expect(answer.type).toBe('aries_pair_ok')
    const parsed = (await asking.next('link')).parsed as Record<string, any>
    expect(parsed.lan.key).toBe(b64(bridge.publicKey))
    expect(parsed.lan.token).not.toBe(bridgeFile().token)
    expect(parsed.relay.serverId).toBe(bridgeFile().relayId)
    expect(parsed.name).toBe('Interop Mac')
    const device = bridge.devices().find((d) => d.token === parsed.lan.token)!
    expect(device.name).toBe('Test Phone')

    // Its own token works, under its own name.
    const own = await interop('phone', answer.link, 'lan', 'ignored').all()
    expect(own.find((l) => l.event === 'projects')).toMatchObject({
      payload: { projects: [{ projectRootPath: realProject }] },
    })

    // Named here: kept in the file, and what it connects as from then on.
    bridge.renameDevice(device.id, '  Kitchen phone ')
    bridge.renameDevice(device.id, '   ')
    expect(bridge.devices().find((d) => d.id === device.id)!.name).toBe('Kitchen phone')
    expect(bridgeFile().devices.find((d: { id: string }) => d.id === device.id).name).toBe('Kitchen phone')
    await interop('phone', answer.link, 'lan', 'ignored').all()
    expect(events.filter((e) => e.type === 'connected').at(-1)!.device).toBe('Kitchen phone')

    // Kept to a folder the project is not in: the list leaves it out.
    bridge.setFolder(device.id, join(home, 'elsewhere'))
    const kept = await interop('phone', answer.link, 'lan', 'ignored').all()
    expect(kept.find((l) => l.event === 'projects')).toMatchObject({ payload: { projects: [] } })
    bridge.setFolder(device.id, null)

    // Refused: nothing paired.
    const refused = interop('pair', `127.0.0.1:${bridge.port}`, b64(bridge.publicKey), 'Other Phone')
    await refused.next('code')
    await until(() => events.filter((e) => e.type === 'pairRequest').length === 2)
    bridge.answerPairing(events.filter((e) => e.type === 'pairRequest')[1].id as number, null)
    expect(((await refused.next('answer')).answer as Record<string, string>).type).toBe('aries_pair_denied')
    expect(bridge.devices()).toHaveLength(1)

    // Revoked: its token no longer opens anything.
    bridge.revoke(device.id)
    const gone = interop('phone', answer.link, 'lan', 'ignored')
    expect(await gone.exited).not.toBe(0)
    expect(gone.lines.some((l) => l.event === 'projects')).toBe(false)
  })

  it('a device with no pairing here is told so and kept waiting, not dropped at once', async () => {
    const said: string[] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => void said.push(args.join(' '))
    // A token that opens nothing; and the right one in a frame from before Aries.
    for (const auth of [
      { type: 'aries_bridge_auth', token: 'revoked-long-ago', device: 'Stale Phone' },
      { type: 'sophon_bridge_auth', token: bridgeFile().token, device: 'Earlier Phone' },
    ]) {
      const socket = await Socket.connect(`ws://127.0.0.1:${bridge.port}/ws`, 3000)
      const channel = await handshake(socket, bridge.publicKey)
      const at = Date.now()
      socket.send(channel.sender.seal(JSON.stringify(auth)))
      // Its hello, as it says it without waiting: dropped.
      socket.send(channel.sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
      const told = JSON.parse(String(channel.receiver.open((await socket.recv(3000))!)))
      expect(told).toMatchObject({ type: 'hello.rejected', reason: expect.stringMatching(/not paired/) })
      expect(bridge.connections().some((c) => c.device === auth.device)).toBe(false)
      // Nothing more comes, and it is let go only after the wait.
      expect(await socket.recv(5000)).toBeNull()
      expect(Date.now() - at).toBeGreaterThanOrEqual(1400)
    }
    // One that leaves first is not waited for.
    const socket = await Socket.connect(`ws://127.0.0.1:${bridge.port}/ws`, 3000)
    const channel = await handshake(socket, bridge.publicKey)
    socket.send(channel.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token: 'no', device: 'Gone' })))
    await socket.recv(3000)
    socket.close()
    console.warn = warn
    // Named in the log, each once: which device it is.
    expect(said.filter((l) => l.includes('"Stale Phone" (aries_bridge_auth)'))).toHaveLength(1)
    expect(said.filter((l) => l.includes('"Earlier Phone" (sophon_bridge_auth)'))).toHaveLength(1)
  })

  it('a phone gone silent is let go', async () => {
    // The handshake and the token, then nothing: no ping.
    const socket = await Socket.connect(`ws://127.0.0.1:${bridge.port}/ws`, 3000)
    const channel = await handshake(socket, bridge.publicKey)
    socket.send(
      channel.sender.seal(
        JSON.stringify({ type: 'aries_bridge_auth', token: bridgeFile().token, device: 'Quiet Phone' }),
      ),
    )
    await until(() => bridge.connections().some((c) => c.device === 'Quiet Phone'))
    await until(() => !bridge.connections().some((c) => c.device === 'Quiet Phone'), 10_000)
    socket.close()
  })
})

describe('this app (TypeScript) through this bridge', () => {
  it('through the relay, both ends deflate what is long; on the LAN neither does', async () => {
    const offer = formatRelayOffer(bridgeFile().relayId, bridge.publicKey, `127.0.0.1:${relayPort}`, false)
    const token = bridgeFile().token as string
    const list = (pad: string) =>
      JSON.stringify({ type: 'session', message: { type: 'project.list.request', requestId: `z-${pad.length}`, pad } })
    const projects = (upstream: { onFrame(l: (f: unknown) => void): void }, id: string) =>
      new Promise<Record<string, any>>((resolve) => {
        upstream.onFrame((f) => {
          const v = JSON.parse(String(f))
          if (v.message?.payload?.requestId === id) resolve(v.message.payload)
        })
      })

    // As a phone away from home: no LAN address answers, so its place at the relay.
    const away = formatPairingLink({ addrs: '127.0.0.1:1', key: bridge.publicKey, token }, offer, 'Mac')
    const upstream = await connectHost(away, { bonjour: false })
    expect(upstream.via).toBe('relay')
    upstream.send(JSON.stringify({ type: 'hello', protocolVersion: 1 }))
    // A request long enough to be deflated: the bridge reads it as it was written.
    const pad = 'the same words again and again. '.repeat(400)
    const got = projects(upstream, `z-${pad.length}`)
    upstream.send(list(pad))
    expect((await got).projects.map((p: { projectRootPath: string }) => p.projectRootPath)).toEqual([realProject])
    upstream.close()

    // What the relay carries of it: binary, and a fraction of the words.
    const wire = async (url: string, deflate: boolean) => {
      const socket = await Socket.connect(url, 3000)
      const channel = await handshake(socket, bridge.publicKey, 10_000, { deflate })
      socket.send(channel.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token, device: 'Wire' })))
      const sealed = channel.sender.seal(list(pad))
      socket.close()
      return sealed
    }
    const relayUrl = `ws://127.0.0.1:${relayPort}/ws?serverId=${bridgeFile().relayId}&role=client&v=2`
    const deflated = await wire(relayUrl, true)
    expect(deflated).toBeInstanceOf(Uint8Array)
    expect((deflated as Uint8Array).length).toBeLessThan(pad.length / 10)
    // The bridge on the LAN takes no deflated records, whatever is offered.
    const plain = await wire(`ws://127.0.0.1:${bridge.port}/ws`, true)
    expect(typeof plain).toBe('string')
    expect((plain as string).length).toBeGreaterThan(pad.length)
  })
})

describe('peer to peer, through this bridge', () => {
  it('its endpoint is started with the kept key and its loopback port; links name it; a device there is served and told', async () => {
    await until(() => existsSync(join(root, 'p2p-key')))
    const key = bridgeFile().p2p as string
    expect(readFileSync(join(root, 'p2p-key'), 'utf8').trim()).toBe(key)
    // The local relay hosts no relay for peer to peer: Aries's own.
    const [mode, port, relay] = readFileSync(join(root, 'p2p-args'), 'utf8').trim().split(' ')
    expect([mode, relay]).toEqual(['host', DEFAULT_P2P_RELAY])
    const id = idOf(new Uint8Array(Buffer.from(key, 'base64')))
    expect(parsePairingLink((await bridge.pairingLink())!)).toMatchObject({ p2p: id, p2pRelay: DEFAULT_P2P_RELAY })

    // What `aries-p2p` hands the bridge, byte for byte: a device's WebSocket.
    const socket = await Socket.connect(`ws://127.0.0.1:${port}/ws`, 3000)
    const channel = await handshake(socket, bridge.publicKey, 10_000, { deflate: true })
    const token = bridgeFile().token as string
    socket.send(
      channel.sender.seal(JSON.stringify({ type: 'aries_bridge_auth', token, device: 'P2P Phone', p2p: true })),
    )
    const opened = async () => JSON.parse(String(channel.receiver.open((await socket.recv(5000))!)))
    // And where it is at the relay now, which the phone keeps in place of its link's.
    const offer = formatRelayOffer(bridgeFile().relayId, bridge.publicKey, `127.0.0.1:${relayPort}`, false)
    expect(await opened()).toEqual({ type: 'aries_bridge_p2p', id, relay: DEFAULT_P2P_RELAY, offer })
    socket.send(channel.sender.seal(JSON.stringify({ type: 'hello', protocolVersion: 1 })))
    const list = { type: 'project.list.request', requestId: 'p2p-1', pad: 'again and again. '.repeat(200) }
    const sealed = channel.sender.seal(JSON.stringify({ type: 'session', message: list }))
    // Away from the LAN, records are deflated.
    expect(sealed).toBeInstanceOf(Uint8Array)
    socket.send(sealed)
    for (;;) {
      const v = await opened()
      if (v.message?.payload?.requestId !== 'p2p-1') continue
      expect(v.message.payload.projects.map((p: { projectRootPath: string }) => p.projectRootPath)).toEqual([
        realProject,
      ])
      break
    }
    expect(bridge.connections()).toMatchObject([{ device: 'P2P Phone', relayed: false, p2p: true }])
    socket.close()
    await until(() => bridge.connections().length === 0)
  })

  it('a phone away from the LAN goes peer to peer first, or the relay first when it prefers, the other when that does not answer, and learns how from a link that did not say', async () => {
    const key = bridgeFile().p2p as string
    const port = readFileSync(join(root, 'p2p-args'), 'utf8').trim().split(' ')[1]
    const id = idOf(new Uint8Array(Buffer.from(key, 'base64')))
    const offer = formatRelayOffer(bridgeFile().relayId, bridge.publicKey, `127.0.0.1:${relayPort}`, false)
    const lan = { addrs: '127.0.0.1:1', key: bridge.publicKey, token: bridgeFile().token as string }
    const asked: [string, string | null, number][] = []
    const told: [string, string | null][] = []
    // As the phone's: `p2p` stands for modules/aries-p2p, whose loopback port reaches the bridge's.
    const env: HostEnv = {
      webSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
      deviceName: () => 'Away P2P Phone',
      reachable: async () => false,
      p2p: async (p2pId, relay, ms) => {
        asked.push([p2pId, relay, ms])
        return `127.0.0.1:${port}`
      },
    }
    const projects = async (upstream: Awaited<ReturnType<typeof connectHostShared>>) => {
      const got = new Promise<Record<string, any>>((resolve) => {
        upstream.onFrame((f) => {
          const v = JSON.parse(String(f))
          if (v.type === 'aries_bridge_p2p') throw new Error('the bridge’s word reached the app')
          if (v.message?.type === 'project.list.response') resolve(v.message.payload)
        })
      })
      upstream.send(JSON.stringify({ type: 'hello', protocolVersion: 1 }))
      upstream.send(JSON.stringify({ type: 'session', message: { type: 'project.list.request', requestId: 'ap-1' } }))
      return (await got).projects.map((p: { projectRootPath: string }) => p.projectRootPath)
    }
    const onP2p = (i: string, r: string | null) => told.push([i, r])

    // Paired before the bridge had an endpoint: the relay, and the bridge says how it is reached.
    const before = formatPairingLink(lan, offer, 'Mac')
    const relayed = await connectHostShared(env, before, { onP2p })
    expect(relayed.via).toBe('relay')
    expect(await projects(relayed)).toEqual([realProject])
    relayed.close()
    expect(asked).toEqual([])
    expect(told).toEqual([[id, DEFAULT_P2P_RELAY]])

    // With it kept: peer to peer first, as a phone prefers unless it says.
    const after = withP2p(before, ...told[0])!
    const first = await connectHostShared(env, after, { onP2p })
    expect(first.via).toBe('p2p')
    expect(asked).toEqual([[id, DEFAULT_P2P_RELAY, 8000]])
    expect(await projects(first)).toEqual([realProject])
    first.close()

    // The relay preferred, and answering: the relay, peer to peer not asked.
    const again = await connectHostShared(env, after, { onP2p, prefer: 'relay' })
    expect(again.via).toBe('relay')
    expect(asked).toHaveLength(1)
    again.close()

    // The relay preferred but not answering: peer to peer, after it.
    const deadOffer = formatRelayOffer(bridgeFile().relayId, bridge.publicKey, '127.0.0.1:1', false)
    const deadRelay = formatPairingLink(lan, deadOffer, 'Mac', { id, relay: DEFAULT_P2P_RELAY })
    const direct = await connectHostShared(env, deadRelay, { onP2p, prefer: 'relay' })
    expect(direct.via).toBe('p2p')
    expect(asked).toHaveLength(2)
    expect(await projects(direct)).toEqual([realProject])
    direct.close()

    // No relay set: peer to peer straight after the LAN.
    const noRelay = formatPairingLink(lan, null, 'Mac', { id, relay: DEFAULT_P2P_RELAY })
    const only = await connectHostShared(env, noRelay, { onP2p })
    expect(only.via).toBe('p2p')
    expect(asked).toHaveLength(3)
    only.close()

    // Neither: an error, and peer to peer rests.
    const failed: string[] = []
    const failing: HostEnv = {
      ...env,
      p2p: async () => Promise.reject(new Error('not reached')),
      p2pFailed: (i) => failed.push(i),
    }
    // What it says is the way tried last: the relay, unless that was tried first.
    await expect(connectHostShared(failing, deadRelay)).rejects.toThrow('Could not connect')
    await expect(connectHostShared(failing, deadRelay, { prefer: 'relay' })).rejects.toThrow('not reached')
    expect(failed).toEqual([id, id])
    await until(() => bridge.connections().length === 0)
  })
})

describe('this app (TypeScript) reaching a Mac (Rust)', () => {
  it('lists the projects through that Mac’s bridge, and through the proxy the page uses', async () => {
    const { url, credential } = discoverIn(serviceHome)
    const mac = interop('bridge', url, credential!)
    const { link } = (await mac.next('bridge')) as unknown as { link: string }
    try {
      const upstream = await connectHost(link, { bonjour: false })
      expect(upstream.via).toBe('lan')
      const got = new Promise<Record<string, any>>((resolve) => {
        upstream.onFrame((f) => {
          const v = JSON.parse(String(f))
          if (v.message?.type === 'project.list.response') resolve(v.message.payload)
        })
      })
      upstream.send(JSON.stringify({ type: 'hello', protocolVersion: 1 }))
      upstream.send(JSON.stringify({ type: 'session', message: { type: 'project.list.request', requestId: 'ts-1' } }))
      expect((await got).projects.map((p: { projectRootPath: string }) => p.projectRootPath)).toEqual([realProject])
      upstream.close()

      // As the page connects: a loopback socket and the proxy's token.
      const proxy = new RemoteProxy(link, null, () => {}, { bonjour: false })
      const proxyUrl = await proxy.start()
      const ws = new WebSocket(proxyUrl)
      const info = await new Promise<Record<string, any>>((resolve, reject) => {
        ws.on('open', () =>
          ws.send(
            JSON.stringify({
              type: 'hello',
              protocolVersion: 1,
              auth: { kind: 'localCredential', token: proxy.token },
            }),
          ),
        )
        ws.on('message', (d) => {
          const v = JSON.parse(String(d))
          if (v.type === 'hello.rejected') reject(new Error(v.reason))
          if (v.message?.payload?.status === 'server_info') resolve(v.message.payload)
        })
      })
      expect(info.hostname).toBeTruthy()
      expect(proxy.status.via).toBe('lan')
      ws.close()
      // Someone else on this machine, without the token: refused.
      const stranger = new WebSocket(proxyUrl)
      const refused = await new Promise<string>((resolve) => {
        stranger.on('open', () =>
          stranger.send(
            JSON.stringify({ type: 'hello', protocolVersion: 1, auth: { kind: 'localCredential', token: 'guess' } }),
          ),
        )
        stranger.on('message', (d) => resolve(JSON.parse(String(d)).type))
      })
      expect(refused).toBe('hello.rejected')
      proxy.stop()
    } finally {
      mac.child.kill()
    }
  })

  it('asks a bridge to pair, as a phone does', async () => {
    let shown = ''
    const pairing = requestPair(`127.0.0.1:${bridge.port}`, bridge.publicKey, 'Another Mac', (c) => (shown = c))
    await until(() => events.filter((e) => e.type === 'pairRequest').length === 3)
    const request = events.filter((e) => e.type === 'pairRequest')[2]
    expect(request.code).toBe(shown)
    bridge.answerPairing(request.id as number, { relay: null, space: null, name: null })
    const link = await pairing
    expect(parsePairingLink(link)?.lan?.addrs).toBe(`127.0.0.1:${bridge.port}`)
  })

  it('speaks the legacy box channel to an old daemon', async () => {
    const old = interop('legacy')
    const { addr, key } = (await old.next('legacy')) as unknown as { addr: string; key: string }
    const socket = await Socket.connect(`ws://${addr}/ws`, 3000)
    const channel = await handshake(socket, new Uint8Array(Buffer.from(key, 'base64')))
    expect(channel.sender.protected).toBe(false)
    socket.send(channel.sender.seal('hello old daemon'))
    expect(channel.receiver.open((await socket.recv(5000))!)).toBe('echo:hello old daemon')
    socket.send(channel.sender.seal(Uint8Array.of(1, 2, 3)))
    expect(channel.receiver.open((await socket.recv(5000))!)).toEqual(Uint8Array.of(3, 2, 1))
    socket.close()
    old.child.kill()
  })
})

describe('what both sides read the same', () => {
  it('pairing links, written here and read there, and back', async () => {
    const key = nacl.randomBytes(32)
    const relay = formatRelayOffer('srv_aries_x', key, 'relay.example.com:443', true)
    const ours = formatPairingLink(
      { addrs: '192.168.1.5:47000,100.70.1.2:47000', key, token: 'tok-1' },
      relay,
      'MacBook Pro · 林 & Co',
    )
    const read = (await interop('link', ours).next('link')).parsed as Record<string, any>
    expect(read).toEqual({
      lan: { addrs: '192.168.1.5:47000,100.70.1.2:47000', key: b64(key), token: 'tok-1' },
      relay: {
        serverId: 'srv_aries_x',
        key: b64(key),
        endpoint: 'relay.example.com:443',
        useTls: true,
        password: null,
        wsUrl: 'wss://relay.example.com:443/ws?serverId=srv_aries_x&role=client&v=2',
      },
      name: 'MacBook Pro · 林 & Co',
      p2p: null,
      p2pRelay: null,
    })
    const theirs = (await interop('format', '10.0.0.2:61034', b64(key), 'tok-2', relay, 'Studio · Lin').next('link'))
      .link as string
    expect(theirs).toBe(formatPairingLink({ addrs: '10.0.0.2:61034', key, token: 'tok-2' }, relay, 'Studio · Lin'))
    const parsed = parsePairingLink(theirs)!
    expect([parsed.lan?.token, parsed.name, parsed.relay?.serverId]).toEqual(['tok-2', 'Studio · Lin', 'srv_aries_x'])
  })

  it('push’s sealed values open on the other side', async () => {
    const mine = nacl.box.keyPair()
    const sealedThere = (await interop('push-seal', b64(mine.publicKey), 'from rust').next('sealed')).sealed as string
    expect(Buffer.from(open(mine.secretKey, sealedThere)!).toString()).toBe('from rust')
    const theirs = nacl.box.keyPair()
    const opened = await interop(
      'push-open',
      b64(theirs.secretKey),
      seal(theirs.publicKey, new TextEncoder().encode('from node')),
    ).next('opened')
    expect(opened.text).toBe('from node')
  })
})
