import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
let forgotten: boolean
let opened: number
const results = new Map<string, (said: Json) => void>()

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'aries-lender-')))
  mkdirSync(join(base, 'web'))
  writeFileSync(join(base, 'web', '.env'), 'KEY=1')
  lenders = []
  trusted = false
  forgotten = false
  opened = 0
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
      else if (message.type === 'borrow/serve')
        say('borrow/serve/response', { requestId: message.requestId, ids: forgotten ? [] : message.ids })
      else {
        opened++
        say(`${String(message.type)}/response`, { requestId: message.requestId, id: ID, cwd: '/there' })
      }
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

  own.setUnasked(ID, 'a1', false)
  ask.mockImplementationOnce(async () => {
    trusted = false
    return 'once'
  })
  expect((await go({ outside: true })).error).toBe('Stopped')
})

it.skipIf(process.platform === 'win32')(
  'lets a delegated worker run freely only when trusted, writable, and unasked',
  async () => {
    let answer: 'no' | 'once' = 'no'
    const ask = vi.fn<LenderOptions['ask']>(async () => answer)
    const own = lender(ask)
    trusted = true
    const web = join(base, 'web')
    const to = { id: 'w1', home: '/home/.aries', readOnly: false }
    expect(await own.openFor('mini', web, to)).toEqual({ place: ID, cwd: '/there' })
    expect(await own.openFor('mini', web, to, ID)).toEqual({ place: ID, cwd: '/there' })
    expect(own.list()).toHaveLength(1)
    expect(opened).toBe(1)
    forgotten = true
    await own.openFor('mini', web, to, ID)
    expect(opened).toBe(2)
    expect(own.list()).toHaveLength(1)
    expect(own.list()[0].worker).toBe('w1')
    expect(own.workersIn('/home/.aries')).toEqual([{ id: ID, worker: 'w1' }])
    expect(own.workersIn('/other')).toEqual([])

    writeFileSync(join(base, 'beside.txt'), 'out of the folder\n')
    const go = (more: Json) => call('a1', 'folder_run', { command: 'cat ../beside.txt', ...more })

    expect(String((await go({})).text)).not.toContain('out of the folder')
    expect(ask).not.toHaveBeenCalled()
    expect(String((await go({ outside: true })).error)).toContain('did not allow')
    answer = 'once'
    expect(String((await go({ outside: true })).text)).toContain('out of the folder')
    expect(ask).toHaveBeenCalledTimes(2)

    own.setUnasked(ID, 'a1', true)
    expect(String((await go({})).text)).toContain('out of the folder')
    expect(String((await go({ outside: true })).text)).toContain('out of the folder')
    expect(ask).toHaveBeenCalledTimes(2)

    trusted = false
    expect(String((await go({ outside: true })).error)).toContain('trusts fully')
    expect(String((await go({})).text)).not.toContain('out of the folder')
    expect(ask).toHaveBeenCalledTimes(2)
  },
)

it.skipIf(process.platform === 'win32')('changes nothing in a folder lent only to read', async () => {
  const ask = vi.fn<LenderOptions['ask']>(async () => 'once')
  const own = lender(ask)
  trusted = true
  writeFileSync(join(base, 'beside.txt'), 'out of the folder\n')
  await own.openFor('mini', join(base, 'web'), { id: 'w1', home: '/home/.aries', readOnly: true })
  own.setUnasked(ID, 'a1', true)
  const refused = async (tool: string, args: Json) =>
    expect(String((await call('a1', tool, args)).error)).toContain('only to read')
  await refused('folder_write', { path: 'a.txt', content: 'a' })
  await refused('folder_edit', { path: '.env', old: '1', new: '2' })
  await refused('folder_run', { command: 'touch a.txt', outside: true })
  const out = await call('a1', 'folder_run', { command: 'touch a.txt; echo x > .env; cat ../beside.txt' })
  expect(String(out.text)).not.toContain('out of the folder')
  expect(existsSync(join(base, 'web', 'a.txt'))).toBe(false)
  expect(readFileSync(join(base, 'web', '.env'), 'utf8')).toBe('KEY=1')
  expect(ask).not.toHaveBeenCalled()

  own.stop()
  const again = lender(ask)
  again.start()
  await vi.waitFor(() => expect(again.list()[0].connected).toBe(true))
  await refused('folder_write', { path: 'a.txt', content: 'a' })
})
