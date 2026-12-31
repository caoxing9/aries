import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type WebSocket, WebSocketServer } from 'ws'
import type { EndpointResult } from '../../shared/bridge'
import { type Computer, Desk } from './desk'
import type { Lender } from './lender'

type Json = Record<string, unknown>

const HOME = '/home/.aries'
const mini: Computer = { id: 'mini', name: 'Mini 01', trusted: true }
let server: WebSocketServer
let service: WebSocket | null
let hellos: Json[]
let heard: Json[]
let gone: string[]
let answer: string
let computers: Computer[]
let places: { id: string; worker: string }[]
let desk: Desk
const lender = {
  openFor: vi.fn<Lender['openFor']>(async () => ({ place: 'p1', cwd: '/there' })),
  close: vi.fn(),
  setUnasked: vi.fn(),
  workerOf: vi.fn((id: string) => (id === 'p1' ? { id: 'w1', home: HOME, cwd: '/there', readOnly: false } : undefined)),
  workersIn: vi.fn(() => places),
}

beforeEach(async () => {
  ;[service, hellos, heard, gone, answer, computers, places] = [null, [], [], [], 'once', [mini], []]
  vi.clearAllMocks()
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  server.on('connection', (ws) => {
    service = ws
    const say = (type: string, payload: Json) =>
      ws.send(JSON.stringify({ type: 'session', message: { type, payload } }))
    ws.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Json & { message: Json }
      if (frame.type === 'hello') {
        hellos.push(frame)
        return say('status', { status: 'server_info' })
      }
      const { message } = frame
      heard.push(message)
      const { requestId } = message
      if (message.type === 'peers/serve') say('peers/serve/response', { requestId, gone })
      if (message.type === 'peers/ask' && answer) say('peers/ask/response', { requestId, answer })
    })
  })
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
  desk = new Desk({
    homes: () => [HOME],
    computers: () => computers,
    local: async () => ({ ok: true, endpoint: { url, token: 'here' } }) as EndpointResult,
    endpoint: async () => ({ ok: true, endpoint: { url: 'ws://there', token: 'there' } }) as EndpointResult,
    lender: lender as unknown as Lender,
    retryMs: 20,
  })
})
afterEach(() => {
  desk.stop()
  server.close()
})

const of = (type: string) => heard.filter((m) => m.type === type)
const served = (n = 1) => vi.waitFor(() => expect(of('peers/serve').length).toBeGreaterThanOrEqual(n))
let next = 1
async function call(payload: Json): Promise<Json> {
  const callId = `c${next++}`
  service!.send(JSON.stringify({ type: 'session', message: { type: 'peers.call', payload: { callId, ...payload } } }))
  return vi.waitFor(() => {
    const said = of('peers/result').find((m) => m.callId === callId)
    expect(said).toBeTruthy()
    return said!
  })
}

const ask = {
  place: 'p1',
  agentId: 'a1',
  computer: 'Mini 01',
  folder: '/web',
  conversation: '',
  kind: 'command' as const,
  text: 'curl x\u202e',
  cwd: '.',
  network: true,
  secrets: false,
  signIn: false,
  outside: false,
}

it('tells the service here which computers there are, without its events', async () => {
  desk.refresh()
  await served()
  expect(hellos[0]).toMatchObject({ auth: { token: 'here' }, capabilities: { events: false } })
  expect(of('peers/serve')[0]).toMatchObject({ computers: [mini], places: [] })
})

it('connects to no service while there is no computer to name', async () => {
  computers = []
  desk.refresh()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(hellos).toEqual([])
})

it('lends for the service here, and only to a computer still paired', async () => {
  desk.refresh()
  await served()
  expect(await call({ op: 'endpoint', host: 'mini' })).toMatchObject({ result: { url: 'ws://there', token: 'there' } })
  const open = { op: 'open', host: 'mini', folder: '/web', worker: 'w1' }
  expect(await call(open)).toMatchObject({ result: { place: 'p1', cwd: '/there' } })
  expect(lender.openFor.mock.lastCall?.slice(0, 3)).toEqual(['mini', '/web', { id: 'w1', home: HOME, readOnly: true }])
  await call({ ...open, readOnly: false, place: 'p1' })
  expect(lender.openFor.mock.lastCall?.slice(2)).toEqual([{ id: 'w1', home: HOME, readOnly: false }, 'p1'])
  lender.openFor.mockRejectedValueOnce(new Error('It is asleep'))
  expect((await call(open)).error).toBe('It is asleep')

  await call({ op: 'unasked', host: 'mini', place: 'p1', agentId: 'a1', on: true })
  expect(lender.setUnasked).toHaveBeenCalledWith('p1', 'a1', true)
  await call({ op: 'close', host: 'mini', place: 'the-users-own' })
  expect(lender.close).not.toHaveBeenCalled()
  await call({ op: 'close', host: 'mini', place: 'p1' })
  expect(lender.close).toHaveBeenCalledWith('p1')

  computers = []
  expect((await call({ op: 'endpoint', host: 'mini' })).error).toContain('no longer paired')
})

it('closes the places whose worker is gone', async () => {
  places = [
    { id: 'p1', worker: 'w1' },
    { id: 'p2', worker: 'w2' },
  ]
  gone = ['p2', 'not-mine']
  desk.refresh()
  await vi.waitFor(() => expect(lender.close).toHaveBeenCalledWith('p2'))
  expect(lender.close).toHaveBeenCalledTimes(1)
})

it('asks in the conversation here, and takes it back', async () => {
  const never = new AbortController().signal
  expect(await desk.ask(HOME, ask, never)).toBe('no')
  desk.refresh()
  await served()
  expect(await desk.ask(HOME, ask, never)).toBe('once')
  const asked = of('peers/ask')[0]
  expect(asked).toMatchObject({ place: 'p1', ask: { text: 'curl x\\u{202e}', network: true } })
  expect(String((asked.ask as Json).warning)).toContain('network')

  answer = 'yes'
  expect(await desk.ask(HOME, ask, never)).toBe('no')
  answer = ''
  const stopped = new AbortController()
  const waiting = desk.ask(HOME, ask, stopped.signal)
  await vi.waitFor(() => expect(of('peers/ask')).toHaveLength(3))
  stopped.abort()
  expect(await waiting).toBe('no')
  await vi.waitFor(() => expect(of('peers/unask')[0].askId).toBe(of('peers/ask')[2].askId))

  const cut = desk.ask(HOME, ask, never)
  await vi.waitFor(() => expect(of('peers/ask')).toHaveLength(4))
  service!.terminate()
  expect(await cut).toBe('no')
  await served(2)
})
