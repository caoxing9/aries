import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'
import type { EndpointResult } from '../../shared/bridge'
import { Lender, type LenderOptions } from './lender'

type Json = Record<string, unknown>

const ID = 'a'.repeat(32)
let base: string
let server: WebSocketServer
let theirs: WebSocket | null
let lenders: Lender[]
let trusted: boolean
const results = new Map<string, (said: Json) => void>()

/** The other computer's service: gives a place, and hears what came of its calls. */
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aries-lender-')))
  mkdirSync(join(base, 'web'))
  writeFileSync(join(base, 'web', '.env'), 'KEY=1')
  lenders = []
  trusted = false
  theirs = null
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  server.on('connection', (ws) => {
    theirs = ws
    const say = (type: string, payload: Json) =>
      ws.send(JSON.stringify({ type: 'session', message: { type, payload } }))
    ws.on('message', (data) => {
      const { type, message } = JSON.parse(String(data)) as { type: string; message: Json }
      if (type === 'hello') say('status', { status: 'server_info' })
      if (type !== 'session') return
      if (message.type === 'borrow/result') results.get(String(message.callId))?.(message)
      else say(`${String(message.type)}/response`, { requestId: message.requestId, id: ID, cwd: '/there' })
    })
  })
})
afterEach(() => {
  for (const l of lenders) l.stop()
  server.close()
  rmSync(base, { recursive: true, force: true })
})

function lender(ask: LenderOptions['ask']): Lender {
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  const made = new Lender({
    file: join(base, 'lent.json'),
    endpoint: async () => ({ ok: true, endpoint: { url, token: '' } }) as EndpointResult,
    nameOf: () => 'Mac mini',
    ask,
    trusted: () => trusted,
    env: () => ({ PATH: process.env.PATH, MINE: 'the user’s' }),
  })
  lenders.push(made)
  return made
}

let next = 1
const call = (agentId: string, tool: string, args: Json): Promise<Json> =>
  new Promise((resolve) => {
    const callId = `c${next++}`
    results.set(callId, resolve)
    const payload = { callId, id: ID, agentId, title: '', tool, args }
    theirs!.send(JSON.stringify({ type: 'session', message: { type: 'borrow.call', payload } }))
  })

it('asks nothing for the conversation set so, and only for it, after a restart too', async () => {
  const ask = vi.fn(async () => 'no' as const)
  const first = lender(ask)
  await first.open('mini', join(base, 'web'))
  const read = (agentId: string) => call(agentId, 'folder_read', { path: '.env' })

  expect(String((await read('a1')).error)).toContain('did not allow')
  first.setUnasked(ID, 'a1', true)
  expect((await read('a1')).text).toContain('KEY=1')
  expect(ask).toHaveBeenCalledTimes(1)
  // Another conversation on the same folder is asked for.
  expect(String((await read('a2')).error)).toContain('did not allow')
  expect(ask).toHaveBeenCalledTimes(2)

  first.stop()
  const again = lender(ask)
  again.start()
  await vi.waitFor(() => expect(again.list()[0].connected).toBe(true))
  expect((await read('a1')).text).toContain('KEY=1')
  expect(ask).toHaveBeenCalledTimes(2)
  again.setUnasked(ID, 'a1', false)
  expect(String((await read('a1')).error)).toContain('did not allow')
})

it('asks for the network in a command, but where nothing is asked', async () => {
  const ask = vi.fn(async () => 'no' as const)
  const own = lender(ask)
  await own.open('mini', join(base, 'web'))
  expect(String((await call('a1', 'folder_run', { command: 'true', network: true })).error)).toContain('did not allow')
  expect(ask).toHaveBeenCalledTimes(1)
  own.setUnasked(ID, 'a1', true)
  await call('a1', 'folder_run', { command: 'true', network: true, secrets: true })
  expect(ask).toHaveBeenCalledTimes(1)
  expect(String((await call('a1', 'folder_read', { path: '../lent.json' })).error)).toContain('own files')
})

it.skipIf(process.platform === 'win32')('runs a command as the user only for a computer trusted fully', async () => {
  let answer: 'no' | 'once' = 'no'
  const ask = vi.fn<LenderOptions['ask']>(async () => answer)
  const own = lender(ask)
  await own.open('mini', join(base, 'web'))
  writeFileSync(join(base, 'beside.txt'), 'out of the folder\n')
  const go = (more: Json) => call('a1', 'folder_run', { command: 'cat ../beside.txt; echo $MINE', ...more })

  // Not trusted: neither when it asks for that, nor in the mode where nothing is asked.
  expect(String((await go({ outside: true })).error)).toContain('trusts fully')
  own.setUnasked(ID, 'a1', true)
  expect(String((await go({ outside: true })).error)).toContain('trusts fully')
  expect(String((await go({})).text)).not.toContain('out of the folder')
  own.setUnasked(ID, 'a1', false)
  expect(ask).not.toHaveBeenCalled()

  trusted = true
  expect(String((await go({ outside: true })).error)).toContain('did not allow')
  expect(ask.mock.lastCall?.[0]).toMatchObject({ outside: true, kind: 'command' })
  answer = 'once'
  expect((await go({ outside: true })).text).toBe('Exit code 0\nout of the folder\nthe user’s')
  expect(ask).toHaveBeenCalledTimes(2)
  own.setUnasked(ID, 'a1', true)
  expect((await go({})).text).toContain('out of the folder')
  expect(ask).toHaveBeenCalledTimes(2)

  // No longer trusted while the user is asked.
  own.setUnasked(ID, 'a1', false)
  ask.mockImplementationOnce(async () => {
    trusted = false
    return 'once'
  })
  expect((await go({ outside: true })).error).toBe('Stopped')
})
