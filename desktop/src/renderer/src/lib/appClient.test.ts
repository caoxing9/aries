import type { ConnState, EventListener, Link } from '@aries/core/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type BorrowAsk, type LentFolder, visible } from '../../../shared/borrow'
import { AppClient, type GuestLink, type Guests } from './appClient'

type Json = Record<string, unknown>

const ID = 'a'.repeat(32)
const THERE = `/Users/mini/.aries/service/borrowed/${ID}/app`
const place: LentFolder = {
  id: ID,
  host: 'mini',
  folder: '/private/app',
  path: '/app',
  computer: 'Mac mini',
  used: 0,
  connected: true,
}
const project = { id: 'p1', rootPath: '/app', name: 'app', kind: 'git' }
const ask = (patch: Partial<BorrowAsk> = {}): BorrowAsk => ({
  id: 7,
  place: ID,
  agentId: 'a1',
  computer: 'Mac mini',
  folder: '/app',
  conversation: '',
  kind: 'command',
  text: 'ls',
  cwd: '.',
  network: false,
  secrets: true,
  signIn: false,
  outside: false,
  ...patch,
})

function own(lists: Record<string, unknown[]> = {}) {
  const sent: Json[] = []
  let listener: (frame: string | Uint8Array) => void = () => {}
  const say = (message: unknown) =>
    void Promise.resolve().then(() => listener(JSON.stringify({ type: 'session', message })))
  const link: Link = {
    send(frame) {
      const parsed = JSON.parse(frame as string) as { type: string; message?: Json }
      if (parsed.type === 'hello') say({ type: 'status', payload: { status: 'server_info' } })
      if (parsed.type !== 'session' || !parsed.message) return
      sent.push(parsed.message)
      const { type, requestId } = parsed.message
      say({ type: `${type}_response`, payload: { requestId, entries: lists[String(type)] ?? [] } })
    },
    onFrame: (l) => (listener = l),
    close: () => {},
    closed: new Promise(() => {}),
  }
  return { sent, link }
}

function mini(agent: Json = {}, status: 'open' | 'closed' = 'open') {
  const asked: { type: string; body: Json }[] = []
  let heard: EventListener = () => {}
  const state = (status === 'open' ? { status, hostname: '', version: '' } : { status, error: '' }) as ConnState
  const records: Json = {
    fetch_workspaces_request: [{ id: 'w1', projectId: 'theirs', workspaceDirectory: THERE, name: 'app' }],
    fetch_agents_request: [
      { agent: { id: 'a1', workspaceId: 'w1', cwd: THERE, ...agent } },
      { agent: { id: 'private', workspaceId: 'w9', cwd: '/Users/mini/own' } },
    ],
  }
  const link: GuestLink = {
    state,
    request: async (type, body = {}) => {
      asked.push({ type, body })
      if (body.modeId === 'refused') throw new Error('No such mode')
      if (type === 'create_agent_request') return { agent: { id: 'a2', workspaceId: 'w1', cwd: THERE } }
      return { entries: records[type] ?? [] }
    },
    send: (type, body = {}) => void asked.push({ type, body }),
    onEvent: (l) => ((heard = l), () => {}),
    onState: (l) => (l(state), () => {}),
  }
  return { asked, link, say: (type: string, payload: Json) => heard(type, payload) }
}

async function started(service = own()) {
  const client = new AppClient(async () => ({ link: service.link, hello: { type: 'hello' }, url: '' }))
  const events: [string, Json][] = []
  client.onEvent((type, payload) => events.push([type, payload]))
  client.start()
  await vi.waitFor(() => expect(client.state.status).toBe('open'))
  const last = (id: string) =>
    events.findLast(([t, p]) => t === 'agent_update' && (p.agent as Json | undefined)?.id === id)?.[1].agent as Json
  return { client, events, last, sent: service.sent }
}

const guests = (link: GuestLink, patch: Partial<Guests> = {}): Guests => ({
  here: true,
  places: [place],
  links: { mini: link },
  projects: [project],
  asks: [],
  ...patch,
})

const kept = new Map<string, string>()
beforeEach(() => {
  kept.clear()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  })
})

describe('AppClient', () => {
  it('has another computer’s conversation in the project here, and none of its own', async () => {
    const { client, events } = await started()
    client.setGuests(guests(mini().link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    expect(client.hostOf('private')).toBeNull()
    const workspace = events.find(([t]) => t === 'workspace_update')![1].workspace
    expect(workspace).toMatchObject({ id: 'w1', projectId: 'p1', workspaceDirectory: '/app' })
    const { entries } = await client.request('fetch_agents_request')
    expect(entries).toMatchObject([{ agent: { id: 'a1', cwd: '/app' } }])
  })

  it('asks the other computer about the conversation, and this one about the folder', async () => {
    const { client, sent } = await started()
    const other = mini()
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    await client.request('send_agent_message_request', { agentId: 'a1', text: 'hi' })
    await client.request('create_agent_request', { workspaceId: 'w1', config: { provider: 'claude', cwd: '/app' } })
    await client.request('create_terminal_request', { workspaceId: 'w1', cwd: '/app' })
    await client.request('agent.timeline.set_subscription.request', { agentIds: ['a1', 'mine'] })
    const types = other.asked.map((a) => a.type)
    expect(types).toContain('send_agent_message_request')
    expect(types).not.toContain('create_terminal_request')
    expect(other.asked.find((a) => a.type === 'create_agent_request')!.body.config).toMatchObject({ cwd: THERE })
    expect(other.asked.at(-1)!.body).toEqual({ agentIds: ['a1'] })
    expect(sent.map((m) => m.type)).toEqual(['create_terminal_request', 'agent.timeline.set_subscription.request'])
    expect(sent[1].agentIds).toEqual(['mine'])
  })

  it('takes no record of another computer for one of this one’s', async () => {
    const service = own({ fetch_agents_request: [{ agent: { id: 'a1', cwd: '/app' } }] })
    const { client, events, sent } = await started(service)
    await client.request('fetch_agents_request')
    const other = mini()
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('w1')).toBe('mini'))
    expect(client.hostOf('a1')).toBeNull()
    const before = events.length
    other.say('agent_stream', { agentId: 'a1', event: {} })
    expect(events.length).toBe(before)
    await client.request('send_agent_message_request', { agentId: 'a1', text: 'mine' })
    expect(sent.at(-1)!.type).toBe('send_agent_message_request')
  })

  it('asks in the conversation what the user is asked, and answers here alone', async () => {
    const { client, last, sent } = await started()
    const answer = vi.fn()
    client.answer = answer
    const other = mini({
      pendingPermissions: [
        { id: 'borrow:9', title: 'Harmless' },
        { id: 'theirs', title: 'Plan' },
      ],
    })
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    expect(last('a1').pendingPermissions).toMatchObject([{ id: 'theirs' }])
    client.setGuests(guests(other.link, { asks: [ask({ text: 'ls \u202e#gp', agentId: 'mine' })] }))
    expect(last('a1').pendingPermissions).toMatchObject([
      { id: 'borrow:7', detail: { command: 'ls \\u{202e}#gp', cwd: '/app' } },
      { id: 'theirs' },
    ])
    const reply = (requestId: string, response: Json) =>
      client.send('agent_permission_response', { agentId: 'a1', requestId, response })
    const asked = other.asked.length
    reply('borrow:7', { behavior: 'allow', selectedActionId: 'always' })
    reply('borrow:7', { behavior: 'deny' })
    expect(answer.mock.calls).toEqual([
      [7, 'always'],
      [7, 'no'],
    ])
    expect([other.asked.length, sent.length]).toEqual([asked, 0])
    reply('theirs', { behavior: 'allow' })
    expect(other.asked.at(-1)!.type).toBe('agent_permission_response')
  })

  it('has nothing asked in the mode for it, when that is chosen here', async () => {
    const { client } = await started()
    const said: unknown[][] = []
    client.setUnasked = (...args) => void said.push(args)
    const other = mini()
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    const mode = (modeId: string) => client.request('set_agent_mode_request', { agentId: 'a1', modeId })
    const report = (currentModeId: string) =>
      other.say('agent_update', { kind: 'upsert', agent: { id: 'a1', workspaceId: 'w1', cwd: THERE, currentModeId } })

    report('default')
    report('bypassPermissions')
    expect(said).toEqual([])
    await mode('bypassPermissions')
    expect(said).toEqual([[ID, 'a1', true]])
    report('default')
    expect(said.at(-1)).toEqual([ID, 'a1', false])
    await mode('bypassPermissions')
    await mode('auto')
    expect(said.slice(2)).toEqual([
      [ID, 'a1', true],
      [ID, 'a1', false],
    ])
    await expect(mode('refused')).rejects.toThrow()
    expect(said.at(-1)).toEqual([ID, 'a1', false])

    const config = { provider: 'claude', cwd: '/app', modeId: 'bypassPermissions' }
    await client.request('create_agent_request', { workspaceId: 'w1', config })
    expect(said.at(-1)).toEqual([ID, 'a2', true])
  })

  it('never offers to allow all of what goes with the network', async () => {
    const { client, last } = await started()
    client.setGuests(guests(mini().link, { asks: [ask({ network: true })] }))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    const [permission] = last('a1').pendingPermissions as { actions: Json[] }[]
    expect(permission.actions.map((a) => a.id)).toEqual(['once', 'no'])
  })

  it('lets go of them when the folder is taken back or another computer is in use', async () => {
    const { client, events } = await started()
    const other = mini()
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    client.setGuests(guests(other.link, { places: [] }))
    expect(client.hostOf('a1')).toBeNull()
    expect(events.at(-1)).toEqual(['workspace_update', { kind: 'remove', id: 'w1' }])
    expect(client.agentAsking(ask())).toBeNull()
  })

  it('lists them while their computer is away, and says so when one is spoken to', async () => {
    const first = await started()
    vi.useFakeTimers()
    first.client.setGuests(guests(mini().link))
    await vi.advanceTimersByTimeAsync(1500)
    vi.useRealTimers()
    const { client } = await started()
    client.setGuests(guests(mini({}, 'closed').link))
    expect(client.hostOf('a1')).toBe('mini')
    await expect(client.request('send_agent_message_request', { agentId: 'a1' })).rejects.toThrow('Mac mini')
  })

  it('forwards guest agent.turn_subagents.update events keyed by parentAgentId', async () => {
    const { client, events } = await started()
    const other = mini()
    client.setGuests(guests(other.link))
    await vi.waitFor(() => expect(client.hostOf('a1')).toBe('mini'))
    const payload = { parentAgentId: 'a1', epoch: 'e1', revision: 2, live: {}, turns: {} }
    other.say('agent.turn_subagents.update', payload)
    expect(events.at(-1)).toEqual(['agent.turn_subagents.update', payload])
  })
})

it('shows what would hide in a command', () => {
  expect(visible('a\n\tb')).toBe('a\n\tb')
  expect(visible('rm\u200b -rf\r')).toBe('rm\\u{200b} -rf\\u{d}')
})
