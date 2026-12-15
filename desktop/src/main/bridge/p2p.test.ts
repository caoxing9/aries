import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { hostedRelay, idOf, newSecret, P2pDialer, P2pHost } from './p2p'

const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('idOf', () => {
  it('is the Ed25519 public key in hex, as iroh writes an endpoint id', () => {
    // crates/aries-p2p's `an_id_is_the_public_key_in_hex` has the same pair.
    expect(idOf(new Uint8Array(32).fill(7))).toBe('ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c')
    const secret = newSecret()
    expect(idOf(secret)).toMatch(/^[0-9a-f]{64}$/)
    expect(idOf(secret)).not.toBe(idOf(newSecret()))
  })
})

describe('hostedRelay', () => {
  const servers: { close(): void }[] = []
  afterEach(() => {
    for (const s of servers.splice(0)) s.close()
  })

  /** A relay server whose `/p2p` answers `answer` (`undefined`: no `/p2p`). */
  const relayServer = async (answer: unknown) => {
    const http = createServer((_req, res) => res.writeHead(400).end())
    const wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, head) => {
      if (answer === undefined || req.url !== '/p2p') return socket.destroy()
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify(answer)))
    })
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    servers.push({ close: () => (wss.close(), http.close()) })
    const at = http.address()
    return `127.0.0.1:${typeof at === 'object' && at ? at.port : 0}`
  }

  it('reads the relay a relay server hosts, or that it hosts none', async () => {
    expect(await hostedRelay(await relayServer({ url: 'https://1.2.3.4:3443' }), false)).toBe('https://1.2.3.4:3443')
    expect(await hostedRelay(await relayServer({ url: null }), false)).toBeNull()
  })

  it('is undefined when the relay server does not answer', async () => {
    expect(await hostedRelay('127.0.0.1:1', false, 1000)).toBeUndefined()
  })
})

describe('P2pHost', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  /** A program that says how it was started (each start a line), says it is online, and stays until told. */
  const program = () => {
    dir = mkdtempSync(join(tmpdir(), 'aries-p2p-'))
    const path = join(dir, 'aries-p2p')
    writeFileSync(
      path,
      `#!/bin/sh\nIFS= read -r key\necho "$* $key" >> "${dir}/starts"\necho '{"online":true}'\ncat >/dev/null\n`,
    )
    chmodSync(path, 0o755)
    return { path, starts: () => (existsSync(join(dir!, 'starts')) ? readFileSync(join(dir!, 'starts'), 'utf8') : '') }
  }

  it('runs the endpoint with its key, port and relay; again on the relay asked anew when that changes', async () => {
    const p = program()
    let relay: string | null | undefined = 'https://one:3443'
    const told: string[] = []
    const secret = newSecret()
    const host = new P2pHost({
      program: p.path,
      secret,
      port: 4321,
      relay: async () => relay,
      onRelay: (r) => told.push(r),
      checkEvery: 50,
    })
    host.start('https://fallback:3443')
    const key = Buffer.from(secret).toString('base64')
    await until(() => host.online)
    expect(p.starts().trim().split('\n')).toEqual([`host 4321 https://one:3443 ${key}`])
    expect(host.relay).toBe('https://one:3443')

    // The relay server unreachable now: it stays where it is.
    relay = undefined
    await new Promise((r) => setTimeout(r, 200))
    expect(p.starts().trim().split('\n')).toHaveLength(1)

    relay = 'https://two:3443'
    await until(() => p.starts().trim().split('\n').length === 2)
    expect(p.starts().trim().split('\n')[1]).toBe(`host 4321 https://two:3443 ${key}`)
    expect(told).toEqual(['https://one:3443', 'https://two:3443'])
    host.stop()
  })
})

describe('P2pDialer', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  /** `aries-p2p dial` as a stand-in: what it is asked goes to a file; a port for each forward, an error for "bad", nothing for "slow". */
  const program = () => {
    dir = mkdtempSync(join(tmpdir(), 'aries-p2p-dial-'))
    const path = join(dir, 'aries-p2p')
    const log = join(dir, 'asked')
    writeFileSync(
      path,
      `#!/usr/bin/env node
const fs = require('fs')
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + ' ' + line + '\\n')
  const v = JSON.parse(line)
  if (v.op !== 'forward' || v.id === 'slow') return
  if (v.id === 'die') process.exit(1)
  console.log(JSON.stringify(v.id === 'bad' ? { n: v.n, error: 'not reached' } : { n: v.n, port: 40000 + v.n }))
})
`,
    )
    chmodSync(path, 0o755)
    return { path, asked: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
  }

  it('asks the program for a loopback port per computer, and says what it could not reach', async () => {
    const p = program()
    const d = new P2pDialer(p.path)
    expect(await d.forward('abc', 'https://r:3443', 8000)).toBe('127.0.0.1:40001')
    await expect(d.forward('bad', null, 8000)).rejects.toThrow('not reached')
    d.warm('https://r:3443')
    d.networkChanged()
    await until(() => p.asked().length === 4)
    const asked = p.asked().map((l) => l.split(' ')[0] + ' ' + (JSON.parse(l.slice(5)) as { op: string }).op)
    expect(asked).toEqual(['dial forward', 'dial forward', 'dial warm', 'dial network_changed'])
    d.stop()
  })

  it('gives up on an answer that does not come, and starts the program again after it stopped', async () => {
    const p = program()
    const d = new P2pDialer(p.path)
    await expect(d.forward('slow', null, 10)).rejects.toThrow('did not answer')
    await expect(d.forward('die', null, 8000)).rejects.toThrow('stopped')
    // The third asked: answered by a program started again.
    expect(await d.forward('abc', null, 8000)).toBe('127.0.0.1:40003')
    d.stop()
  })

  it('rests after a failure, until the network changes', () => {
    const d = new P2pDialer('/nonexistent')
    expect(d.resting('x')).toBe(false)
    d.failedFor('x')
    expect(d.resting('x')).toBe(true)
    expect(d.resting('y')).toBe(false)
    d.networkChanged()
    expect(d.resting('x')).toBe(false)
  })
})
