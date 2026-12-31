import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'
import { conversationContext, withNotes, withQuotes } from '@aries/core/text'
import { client, setDraft, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { editQueued, escapeComposer, steerQueued, unqueue } from '../composer/actions'
import { outgoing } from '../composer/doc'
import { clearSessions, conversationLabel, stateOf } from '../composer/editor'
import {
  addQuote,
  findPictures,
  notesOf,
  picturesKey,
  quotesOf,
  startFollowing,
  stopFollowing,
  useTimelineUi,
} from '../timeline/store'
import { scrollFindRangeIntoView } from './Find'
import { selectedTextIn, subscribeSelectionChange } from './MessageActions'
import {
  addFiles,
  attachmentsOf,
  capRecord,
  cleanupSettledSubagents,
  clearAttachments,
  closeElsewhere,
  closeSubagent,
  commandsKey,
  deleteSubagent,
  deliver,
  editFrom,
  fork,
  holdQueue,
  keepSent,
  loadAgentWork,
  loadCommands,
  loadSubTimeline,
  markSentPersisted,
  mergeSubTimelineItems,
  openSubagent,
  pruneSentCache,
  putAttachments,
  sendFromComposer,
  subTimelineKey,
  type Sent,
  useConversation,
  watchElsewhere,
} from './store'
import { UPLOAD_LIMIT } from '@aries/core/conversation'
import type { Item } from '@aries/core/timeline'

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void }

function held() {
  const answers: Answer[] = []
  const request = vi
    .spyOn(client, 'request')
    .mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve, reject })) as never)
  return { request, answers }
}

const compact = { name: 'compact', description: 'Summarize', hint: '', skill: false }
const tidy = { name: 'tidy', description: 'Tidy up', hint: '', skill: true }
const listed = (key: string) => useConversation.getState().commands[key]

describe('loadCommands', () => {
  afterEach(() => vi.restoreAllMocks())

  it('asks again each time, one question at a time, the list known shown meanwhile', async () => {
    const { request, answers } = held()
    const key = commandsKey('a1')
    loadCommands('a1')
    expect(listed(key)).toBe('loading')
    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(1)
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact]))

    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(2)
    expect(listed(key)).toEqual([compact])
    answers[1].resolve({
      commands: [
        { name: 'compact', description: 'Summarize' },
        { name: 'tidy', description: 'Tidy up', kind: 'skill' },
      ],
    })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact, tidy]))
  })

  it('keeps the list known when the asking fails', async () => {
    const { answers } = held()
    const key = commandsKey(undefined, 'codex', '/w')
    loadCommands(undefined, 'codex', '/w')
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed(key)).toEqual([compact]))
    loadCommands(undefined, 'codex', '/w')
    answers[1].reject(new Error('timed out'))
    await new Promise((done) => setTimeout(done, 0))
    expect(listed(key)).toEqual([compact])
  })

  it('ignores stale loadAgentWork snapshots superseded by newer loads', async () => {
    const { answers } = held()
    loadAgentWork('a-race')
    loadAgentWork('a-race')
    answers[2].resolve({
      subagents: [{ id: 's-new', parentAgentId: 'a-race', title: 'New', status: 'completed' }],
    })
    answers[3].resolve({ items: [] })
    await vi.waitFor(() => expect(useConversation.getState().subagents['a-race']?.map((s) => s.id)).toEqual(['s-new']))

    answers[0].resolve({
      subagents: [{ id: 's-stale', parentAgentId: 'a-race', title: 'Stale', status: 'running' }],
    })
    answers[1].resolve({ items: [] })
    await new Promise((done) => setTimeout(done, 0))
    expect(useConversation.getState().subagents['a-race']?.map((s) => s.id)).toEqual(['s-new'])
  })
})

describe('sub-timeline merging & cache bounds', () => {
  it('merges consecutive assistant and reasoning deltas in O(N) while dropping blank assistant starts', () => {
    const items: Item[] = [
      { kind: 'assistant', text: '   ' },
      { kind: 'reasoning', text: 'think ' },
      { kind: 'reasoning', text: 'more' },
      { kind: 'assistant', text: 'Hello', at: '2026-01-01T00:00:00Z' },
      { kind: 'assistant', text: ' world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
    ]
    expect(mergeSubTimelineItems(items)).toEqual([
      { kind: 'reasoning', text: 'think more' },
      { kind: 'assistant', text: 'Hello world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
    ])
  })

  it('caps subTimelines while preserving the active keepKey and bounds sent caches', () => {
    const map: Record<string, number> = {}
    for (let i = 0; i < 25; i++) map[`sub-${i}`] = i
    const capped = capRecord(map, 20, 'sub-0')
    expect(Object.keys(capped)).toHaveLength(20)
    expect('sub-0' in capped).toBe(true)
    expect('sub-1' in capped).toBe(false)
    expect('sub-24' in capped).toBe(true)

    const sent: Record<string, Sent> = {}
    const sentByText: Record<string, Sent> = {}
    for (let i = 0; i < 100; i++) {
      const entry: Sent = { thumbs: [], images: [`img-${i}`], imageNames: [], files: [] }
      sent[`m-${i}`] = entry
      sentByText[`text-${i}`] = entry
    }
    const pruned = pruneSentCache(sent, sentByText, 80)
    expect(Object.keys(pruned.sent)).toHaveLength(80)
    expect(Object.keys(pruned.sentByText)).toHaveLength(80)
    expect('m-0' in pruned.sent).toBe(false)
    expect('text-0' in pruned.sentByText).toBe(false)
    expect('m-99' in pruned.sent).toBe(true)
  })

  it('populates sent cache synchronously, retains bounded full-res LRU until persisted, and prunes removed agents', async () => {
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1'), a2: mk('a2') } })
    useConversation.setState({ sent: {}, sentByText: {} })

    const first = keepSent(
      'msg-1',
      'hello-1',
      [{ name: 'pic1.png', mime: 'image/png', data: 'AAAA' }],
      ['doc.txt'],
      'a1',
    )
    const immediate = useConversation.getState().sent['msg-1']
    expect(immediate?.thumbs).toEqual(['data:image/png;base64,AAAA'])
    expect(immediate?.images).toEqual(['data:image/png;base64,AAAA'])
    expect(immediate?.files).toEqual(['doc.txt'])

    const tasks: Promise<void>[] = [first]
    for (let i = 2; i <= 7; i++) {
      tasks.push(
        keepSent(`msg-${i}`, `hello-${i}`, [{ name: `pic${i}.png`, mime: 'image/png', data: `D${i}` }], [], 'a1'),
      )
      markSentPersisted(`msg-${i}`, `hello-${i}`)
    }
    await Promise.all(tasks)
    expect(useConversation.getState().sent['msg-1']?.images).toEqual(['data:image/png;base64,AAAA'])

    markSentPersisted('msg-1', 'hello-1')
    expect(useConversation.getState().sent['msg-1']?.images).toEqual([])
    expect(useConversation.getState().sentByText['hello-1']?.images).toEqual([])
    expect(useConversation.getState().sent['msg-1']?.thumbs).toHaveLength(1)
    for (let i = 2; i <= 7; i++) {
      expect(useConversation.getState().sent[`msg-${i}`]?.images).toEqual([`data:image/png;base64,D${i}`])
    }

    await keepSent('msg-8', 'hello-8', [{ name: 'pic8.png', mime: 'image/png', data: 'D8' }], [], 'a1')
    expect(useConversation.getState().sent['msg-2']?.images).toEqual([])
    expect(useConversation.getState().sentByText['hello-2']?.images).toEqual([])
    expect(useConversation.getState().sent['msg-8']?.images).toEqual(['data:image/png;base64,D8'])

    const request = vi.spyOn(client, 'request').mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline'))
    try {
      expect(await deliver('a1', 'sent-ok', [{ name: 'ok.png', mime: 'image/png', data: 'OKAY' }], [])).toBe(true)
      expect(useConversation.getState().sent['msg-3']?.images).toEqual([])
      expect(useConversation.getState().sentByText['sent-ok']?.images).toEqual(['data:image/png;base64,OKAY'])

      expect(await deliver('a1', 'sent-fail', [{ name: 'fail.png', mime: 'image/png', data: 'FAIL' }], [])).toBe(false)
      expect(useConversation.getState().sentByText['sent-fail']?.images).toEqual(['data:image/png;base64,FAIL'])
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      vi.restoreAllMocks()
    }

    useConversation.setState((s) => ({
      subagents: {
        ...s.subagents,
        a1: [{ id: 'sub-1', parentId: 'a1', title: 'S1', subtitle: '', status: 'completed', swarm: false }],
        a2: [{ id: 'sub-2', parentId: 'a2', title: 'S2', subtitle: '', status: 'completed', swarm: false }],
      },
      subTimelines: {
        ...s.subTimelines,
        [subTimelineKey('a1', 'sub-1')]: { items: [], loading: false },
        [subTimelineKey('a2', 'sub-2')]: { items: [], loading: false },
      },
      background: { ...s.background, a1: [], a2: [] },
      commands: { ...s.commands, a1: [], a2: [] },
      queues: { ...s.queues, a1: [], a2: [] },
    }))

    useApp.setState({ agents: { a2: mk('a2') } })
    const st = useConversation.getState()
    expect(st.subagents.a1).toBeUndefined()
    expect(st.subTimelines[subTimelineKey('a1', 'sub-1')]).toBeUndefined()
    expect(st.background.a1).toBeUndefined()
    expect(st.commands.a1).toBeUndefined()
    expect(st.queues.a1).toBeUndefined()
    expect(st.sent['msg-1']).toBeUndefined()
    expect(st.sent['msg-8']).toBeUndefined()
    expect(st.subagents.a2).toHaveLength(1)
    expect(st.subTimelines[subTimelineKey('a2', 'sub-2')]).toBeDefined()
  })

  it('pauses watchElsewhere polling while document is hidden and refreshes immediately when visible', async () => {
    vi.useFakeTimers()
    const prevConn = useApp.getState().conn
    const listeners = new Set<() => void>()
    let hidden = false
    const prevDoc = globalThis.document
    const request = vi.spyOn(client, 'request').mockResolvedValue({ sessions: ['sess-1'] })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get hidden() {
          return hidden
        },
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      },
    })
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      sessionId: 'sess-1',
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ conn: { status: 'open', hostname: 'local', version: '1.0.0' }, agents: { a1: mk('a1') } })
    const stop = watchElsewhere()
    try {
      expect(request).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledWith('provider.claude.background.list.request', {})
      await Promise.resolve()
      expect(useConversation.getState().elsewhere).toEqual(['sess-1'])
      vi.advanceTimersByTime(5000)
      expect(request).toHaveBeenCalledTimes(2)

      hidden = true
      for (const fn of listeners) fn()
      vi.advanceTimersByTime(20_000)
      expect(request).toHaveBeenCalledTimes(2)

      hidden = false
      for (const fn of listeners) fn()
      expect(request).toHaveBeenCalledTimes(3)

      const { useHosts } = await import('../hosts/store')
      useHosts.setState({
        state: {
          current: 'remote-mac',
          via: 'relay',
          error: null,
          computer: 'This Mac',
          localService: true,
          spaces: [{ id: null, name: 'This Mac', kind: 'mac', detail: '', named: false, current: false }],
          hosts: [{ id: 'remote-mac', name: 'Office Mac', kind: 'paired', detail: '', current: true, trusted: true }],
          lenders: [],
        },
      })
      expect(useConversation.getState().elsewhere).toEqual([])
      vi.advanceTimersByTime(15_000)
      expect(request).toHaveBeenCalledTimes(3)

      useHosts.setState({ state: null })
      expect(request).toHaveBeenCalledTimes(4)
    } finally {
      stop()
      const { useHosts } = await import('../hosts/store')
      useHosts.setState({ state: null })
      useApp.setState({ conn: prevConn, agents: {} })
      useConversation.setState({ elsewhere: [] })
      vi.useRealTimers()
      vi.restoreAllMocks()
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
    }
  })

  it('stops a background Claude session via RPC and handles errors cleanly', async () => {
    const request = vi
      .spyOn(client, 'request')
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'not found' })
      .mockRejectedValueOnce(new Error('not available on remote host'))
    useConversation.setState({ elsewhere: ['sess-1', 'sess-2'] })
    try {
      await closeElsewhere('sess-1')
      expect(request).toHaveBeenNthCalledWith(1, 'provider.claude.background.stop.request', { session: 'sess-1' })
      expect(useConversation.getState().elsewhere).toEqual(['sess-2'])

      await closeElsewhere('sess-2')
      expect(request).toHaveBeenNthCalledWith(2, 'provider.claude.background.stop.request', { session: 'sess-2' })
      expect(useConversation.getState().elsewhere).toEqual(['sess-2'])

      await closeElsewhere('sess-2')
      expect(request).toHaveBeenNthCalledWith(3, 'provider.claude.background.stop.request', { session: 'sess-2' })
      expect(useConversation.getState().elsewhere).toEqual(['sess-2'])
    } finally {
      useConversation.setState({ elsewhere: [] })
      vi.restoreAllMocks()
    }
  })

  it('clears empty cached pictures and retries in-flight findPictures after markSentPersisted', async () => {
    let resolveFindB!: (value: Record<string, unknown>) => void
    let savedA = false
    let savedB = false
    let findBCalls = 0
    const request = vi.spyOn(client, 'request').mockImplementation((type, body) => {
      if (type !== 'agent.pictures.request') return Promise.resolve({})
      const messageId = body?.messageId
      if (messageId === 'pic-a') {
        return Promise.resolve({
          pictures: savedA ? [{ mimeType: 'image/png', data: 'FULL_A' }] : [],
        })
      }
      if (messageId === 'pic-b') {
        findBCalls += 1
        if (findBCalls === 1) {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveFindB = resolve
          })
        }
        return Promise.resolve({
          pictures: savedB ? [{ mimeType: 'image/png', data: 'FULL_B' }] : [],
        })
      }
      if (body?.text === 'text only') {
        return Promise.resolve({
          pictures: [{ mimeType: 'image/jpeg', data: 'TEXT_ONLY' }],
        })
      }
      return Promise.resolve({ pictures: [] })
    })

    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { a1: mk('a1') }, conn: { status: 'connecting', attempt: 0 } })
    useConversation.setState({ sent: {}, sentByText: {} })
    useTimelineUi.setState({ pictures: {} })

    try {
      findPictures('a1', 'pic-a', 'see a')
      expect(request).not.toHaveBeenCalled()
      expect(picturesKey('pic-a', 'see a') in useTimelineUi.getState().pictures).toBe(false)

      useApp.setState({ conn: { status: 'open', hostname: 'test', version: '1.0.0' } })
      findPictures('a1', undefined, '   ')
      expect(request).not.toHaveBeenCalled()

      findPictures('a1', undefined, 'text only')
      const keyText = picturesKey(undefined, 'text only')
      await vi.waitFor(() =>
        expect(useTimelineUi.getState().pictures[keyText]).toEqual(['data:image/jpeg;base64,TEXT_ONLY']),
      )
      expect(request).toHaveBeenCalledWith('agent.pictures.request', { agentId: 'a1', text: 'text only' })

      await keepSent('pic-a', 'see a', [{ name: 'a.png', mime: 'image/png', data: 'AAAA' }], [], 'a1')
      findPictures('a1', 'pic-a', 'see a')
      const keyA = picturesKey('pic-a', 'see a')
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyA]).toEqual([]))

      savedA = true
      markSentPersisted('pic-a', 'see a')
      expect(keyA in useTimelineUi.getState().pictures).toBe(false)

      findPictures('a1', 'pic-a', 'see a')
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyA]).toEqual(['data:image/png;base64,FULL_A']))

      await keepSent('pic-b', 'see b', [{ name: 'b.png', mime: 'image/png', data: 'BBBB' }], [], 'a1')
      findPictures('a1', 'pic-b', 'see b')
      const keyB = picturesKey('pic-b', 'see b')
      savedB = true
      markSentPersisted('pic-b', 'see b')
      resolveFindB({ pictures: [] })
      await vi.waitFor(() => expect(useTimelineUi.getState().pictures[keyB]).toEqual(['data:image/png;base64,FULL_B']))
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('bails out of keepSent and markSentPersisted when the owning agent is removed mid-flight while preserving concurrent live writes', async () => {
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    useApp.setState({ agents: { gone: mk('gone'), live: mk('live') } })
    useConversation.setState({ sent: {}, sentByText: {} })

    const goneTask = keepSent('msg-gone', 'bye', [{ name: 'g.png', mime: 'image/png', data: 'GGGG' }], [], 'gone')
    const liveOne = keepSent('msg-live-1', 'one', [{ name: '1.png', mime: 'image/png', data: '1111' }], [], 'live')
    const liveTwo = keepSent('msg-live-2', 'two', [{ name: '2.png', mime: 'image/png', data: '2222' }], [], 'live')

    useApp.setState({ agents: { live: mk('live') } })

    markSentPersisted('msg-gone', 'bye')
    await goneTask
    expect(useConversation.getState().sent['msg-gone']).toBeUndefined()
    expect(useConversation.getState().sentByText.bye).toBeUndefined()

    await liveOne
    markSentPersisted('msg-live-1', 'one')
    await liveTwo
    markSentPersisted('msg-live-2', 'two')
    expect(useConversation.getState().sent['msg-live-1']).toBeDefined()
    expect(useConversation.getState().sent['msg-live-2']).toBeDefined()
  })

  it('polls agent.history.stamps.request in follow() and catches errors gracefully', async () => {
    vi.useFakeTimers()
    const prevConn = useApp.getState().conn
    const mk = (id: string): Agent => ({
      id,
      provider: 'claude',
      cwd: '/repo',
      title: id,
      sessionId: 'sess-1',
      status: 'idle',
      archived: false,
      pinned: false,
      requiresAttention: false,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      modes: [],
      pending: [],
    })
    let call = 0
    const request = vi.spyOn(client, 'request').mockImplementation((type) => {
      if (type === 'agent.history.stamps.request') {
        call += 1
        if (call === 1) return Promise.reject(new Error('not available on lent host'))
        return Promise.resolve({ stamps: [{ size: 512, modified: Date.parse('2026-01-01T00:05:00Z') }] })
      }
      return Promise.resolve({})
    })
    useApp.setState({ conn: { status: 'open', hostname: 'local', version: '1.0.0' }, agents: { f1: mk('f1') } })
    startFollowing()
    try {
      await vi.advanceTimersByTimeAsync(2000)
      expect(request).toHaveBeenCalledWith('agent.history.stamps.request', {
        items: [{ provider: 'claude', cwd: '/repo', session: 'sess-1' }],
      })

      await vi.advanceTimersByTimeAsync(2000)
      expect(request).toHaveBeenCalledWith('refresh_agent_request', { agentId: 'f1' })
    } finally {
      stopFollowing()
      useApp.setState({ conn: prevConn, agents: {} })
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })
})

describe('scrollFindRangeIntoView', () => {
  it('uses scrollIntoView when content-visibility:auto yields a zero-sized range rect, else scrolls the container', () => {
    const scrollIntoView = vi.fn()
    const scrollTo = vi.fn()
    const root = {
      scrollTop: 100,
      getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600, left: 0, right: 800, width: 800 }),
      scrollTo,
    } as unknown as HTMLElement

    const hiddenRange = {
      getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(hiddenRange, root)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
    expect(scrollTo).not.toHaveBeenCalled()

    const offscreenRange = {
      getBoundingClientRect: () => ({ width: 40, height: 16, top: 900, bottom: 916, left: 10, right: 50 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(offscreenRange, root)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledWith({ top: 800, behavior: 'smooth' })

    const visibleRange = {
      getBoundingClientRect: () => ({ width: 40, height: 16, top: 200, bottom: 216, left: 10, right: 50 }),
      startContainer: { parentElement: { scrollIntoView } },
    } as unknown as Range
    scrollFindRangeIntoView(visibleRange, root)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })
})

describe('MessageActions selection tracking and clipping', () => {
  it('shares a single document selectionchange listener and cleans it up at zero subscribers', () => {
    const prevDoc = globalThis.document
    const added: Record<string, Set<() => void>> = {}
    const addEventListener = vi.fn((type: string, fn: () => void) => {
      ;(added[type] ??= new Set()).add(fn)
    })
    const removeEventListener = vi.fn((type: string, fn: () => void) => {
      added[type]?.delete(fn)
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { addEventListener, removeEventListener },
    })
    try {
      const a = vi.fn()
      const b = vi.fn()
      const offA = subscribeSelectionChange(a)
      const offB = subscribeSelectionChange(b)
      expect(addEventListener).toHaveBeenCalledTimes(1)

      for (const fn of added.selectionchange ?? []) fn()
      expect(a).toHaveBeenCalledTimes(1)
      expect(b).toHaveBeenCalledTimes(1)

      offA()
      expect(removeEventListener).not.toHaveBeenCalled()
      for (const fn of added.selectionchange ?? []) fn()
      expect(a).toHaveBeenCalledTimes(1)
      expect(b).toHaveBeenCalledTimes(2)

      offB()
      expect(removeEventListener).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
    }
  })

  it('extracts intersecting selection text while ignoring data-find-skip and empty boundary intersections', () => {
    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    const prevRange = globalThis.Range

    interface FakeNode {
      nodeType: number
      tagName?: string
      nodeValue?: string
      attrs?: Record<string, string>
      classes?: Set<string>
      firstChild: FakeNode | null
      nextSibling: FakeNode | null
      hasAttribute: (k: string) => boolean
      classList: { contains: (c: string) => boolean }
    }

    const textNode = (value: string): FakeNode => ({
      nodeType: 3,
      nodeValue: value,
      firstChild: null,
      nextSibling: null,
      hasAttribute: () => false,
      classList: { contains: () => false },
    })

    const elemNode = (
      tagName: string,
      children: FakeNode[],
      attrs: Record<string, string> = {},
      classes: string[] = [],
    ): FakeNode => {
      for (let i = 0; i < children.length - 1; i++) children[i].nextSibling = children[i + 1]
      return {
        nodeType: 1,
        tagName,
        attrs,
        classes: new Set(classes),
        firstChild: children[0] ?? null,
        nextSibling: null,
        hasAttribute: (k: string) => k in attrs,
        classList: { contains: (c: string) => classes.includes(c) },
      }
    }

    const fragment = (children: FakeNode[]): FakeNode => {
      for (let i = 0; i < children.length - 1; i++) children[i].nextSibling = children[i + 1]
      return {
        nodeType: 11,
        firstChild: children[0] ?? null,
        nextSibling: null,
        hasAttribute: () => false,
        classList: { contains: () => false },
      }
    }

    type MockRangeState = {
      start: number
      end: number
      intersects: (node: unknown) => boolean
      text: string
      slice: (start: number, end: number) => FakeNode
    }

    let currentRange!: MockRangeState
    const rootBounds = new Map<unknown, [number, number]>()
    const rootA = { contains: () => false } as unknown as HTMLElement
    const rootB = { contains: () => false } as unknown as HTMLElement
    rootBounds.set(rootA, [0, 10])
    rootBounds.set(rootB, [10, 20])

    const makeRange = (start = 0, end = 0) => {
      const r = {
        startContainer: { pos: start },
        startOffset: start,
        endContainer: { pos: end },
        endOffset: end,
        commonAncestorContainer: {},
        get collapsed() {
          return this.startOffset >= this.endOffset
        },
        intersectsNode: (node: unknown) => currentRange.intersects(node),
        selectNodeContents(node: unknown) {
          const [s, e] = rootBounds.get(node) ?? [0, 0]
          this.startContainer = { pos: s }
          this.startOffset = s
          this.endContainer = { pos: e }
          this.endOffset = e
        },
        cloneRange() {
          return makeRange(this.startOffset, this.endOffset)
        },
        setStart(c: { pos: number }, o: number) {
          this.startContainer = c
          this.startOffset = o
        },
        setEnd(c: { pos: number }, o: number) {
          this.endContainer = c
          this.endOffset = o
        },
        compareBoundaryPoints(how: number, other: { startOffset: number; endOffset: number }) {
          if (how === 0) return Math.sign(this.startOffset - other.startOffset)
          if (how === 2) return Math.sign(this.endOffset - other.endOffset)
          return 0
        },
        cloneContents() {
          return currentRange.slice(this.startOffset, this.endOffset)
        },
      }
      return r
    }

    Object.defineProperty(globalThis, 'Range', {
      configurable: true,
      value: { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createRange: () => makeRange() },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          getRangeAt: () => makeRange(currentRange.start, currentRange.end),
          toString: () => currentRange.text,
        }),
      },
    })

    try {
      currentRange = {
        start: 3,
        end: 10,
        intersects: (node) => node === rootA || node === rootB,
        text: 'triple clicked line',
        slice: (s, e) => {
          if (s === 3 && e === 10) {
            return fragment([
              elemNode('P', [textNode('triple clicked line')]),
              elemNode('DIV', [textNode('15:39')], { 'data-find-skip': '' }, ['select-none']),
            ])
          }
          return fragment([])
        },
      }
      expect(selectedTextIn(rootA)).toBe('triple clicked line')
      expect(selectedTextIn(rootB)).toBeNull()

      currentRange = {
        start: 5,
        end: 15,
        intersects: (node) => node === rootA || node === rootB,
        text: 'tail of A\nhead of B',
        slice: (s, e) => {
          if (s === 5 && e === 10) {
            return fragment([
              elemNode('P', [textNode('tail of A')]),
              elemNode('DIV', [textNode('15:39')], { 'data-find-skip': '' }),
            ])
          }
          if (s === 10 && e === 15) {
            return fragment([elemNode('P', [textNode('head of B')])])
          }
          return fragment([])
        },
      }
      expect(selectedTextIn(rootA)).toBe('tail of A')
      expect(selectedTextIn(rootB)).toBe('head of B')
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'Range', { configurable: true, value: prevRange })
    }
  })
})

describe('waiting on workers queueing', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    useConversation.setState({ queues: {}, held: {}, sendNextAs: null })
  })

  const makeAgent = (patch: Partial<Agent> = {}): Agent => ({
    id: 'parent-1',
    provider: 'claude',
    cwd: '/repo',
    title: 'Parent',
    status: 'idle',
    archived: false,
    pinned: false,
    requiresAttention: false,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    lastUserMessageAt: '2026-01-01T00:00:00Z',
    modes: [],
    pending: [],
    ...patch,
  })

  it('queues under queue mode while waiting on workers and flushes only after workers and synthesis finish', async () => {
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    const prevBehavior = useSettings.getState().sendBehavior
    useSettings.setState({ sendBehavior: 'queue' })
    const waiting = makeAgent({ status: 'idle', waitingOnWorkers: 2 })
    useApp.setState({ agents: { [waiting.id]: waiting } })
    try {
      expect(sendFromComposer(waiting, 'Next step after workers')).toBe(true)
      expect(useConversation.getState().queues[waiting.id]).toHaveLength(1)
      expect(request).not.toHaveBeenCalled()

      useApp.setState({ agents: { [waiting.id]: makeAgent({ status: 'running', waitingOnWorkers: 0 }) } })
      expect(useConversation.getState().queues[waiting.id]).toHaveLength(1)
      expect(request).not.toHaveBeenCalled()

      useApp.setState({ agents: { [waiting.id]: makeAgent({ status: 'idle', waitingOnWorkers: 0 }) } })
      await vi.waitFor(() => expect(useConversation.getState().queues[waiting.id]).toEqual([]))
      expect(request).toHaveBeenCalledWith(
        'send_agent_message_request',
        expect.objectContaining({ agentId: waiting.id, text: 'Next step after workers' }),
      )
    } finally {
      useSettings.setState({ sendBehavior: prevBehavior })
    }
  })

  it('sends immediately without activeTurnBehavior hint when parent is idle-waiting under steer mode', async () => {
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    const prevBehavior = useSettings.getState().sendBehavior
    useSettings.setState({ sendBehavior: 'steer' })
    const waiting = makeAgent({ status: 'idle', waitingOnWorkers: 1 })
    useApp.setState({ agents: { [waiting.id]: waiting } })
    try {
      expect(sendFromComposer(waiting, 'Start now')).toBe(true)
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      const payload = request.mock.calls[0]?.[1] as Record<string, unknown>
      expect(payload.agentId).toBe(waiting.id)
      expect(payload.text).toBe('Start now')
      expect(payload.activeTurnBehavior).toBeUndefined()
    } finally {
      useSettings.setState({ sendBehavior: prevBehavior })
    }
  })

  it('drops in-flight loadAgentWork and stale loadSubTimeline responses after removal or newer refreshes', async () => {
    const mk = (id: string): Agent => makeAgent({ id })
    let resolveSubs!: (v: Record<string, unknown>) => void
    let resolveBg!: (v: Record<string, unknown>) => void
    let resolveSubTl1!: (v: Record<string, unknown>) => void
    let resolveSubTl2!: (v: Record<string, unknown>) => void
    let subTlCalls = 0
    vi.spyOn(client, 'request').mockImplementation((type) => {
      if (type === 'agent.provider_subagents.list.request') {
        return new Promise((r) => {
          resolveSubs = r
        })
      }
      if (type === 'agent.background_work.list.request') {
        return new Promise((r) => {
          resolveBg = r
        })
      }
      if (type === 'agent.provider_subagents.timeline.get.request') {
        subTlCalls += 1
        if (subTlCalls === 1) {
          return new Promise((r) => {
            resolveSubTl1 = r
          })
        }
        return new Promise((r) => {
          resolveSubTl2 = r
        })
      }
      return Promise.resolve({})
    })

    useApp.setState({ agents: { gone: mk('gone'), live: mk('live') } })
    useConversation.setState({ subagents: {}, background: {}, subTimelines: {} })

    loadAgentWork('gone')
    useApp.setState({ agents: { live: mk('live') } })

    resolveSubs({
      subagents: [{ id: 's1', parentAgentId: 'gone', title: 'Stale', status: 'completed' }],
    })
    resolveBg({ items: [{ id: 'bg1', kind: 'shell', status: 'running', summary: 'stale' }] })
    await Promise.resolve()
    await Promise.resolve()

    expect(useConversation.getState().subagents.gone).toBeUndefined()
    expect(useConversation.getState().background.gone).toBeUndefined()

    const pQuiet1 = loadSubTimeline('live', 'sub-1', true)
    const pQuietCoalesced = loadSubTimeline('live', 'sub-1', true)
    await pQuietCoalesced
    expect(subTlCalls).toBe(1)

    const pExplicit = loadSubTimeline('live', 'sub-1', false)
    expect(subTlCalls).toBe(2)
    resolveSubTl2({ rows: [{ item: { type: 'assistant_message', text: 'fresh' } }] })
    await pExplicit
    resolveSubTl1({ rows: [{ item: { type: 'assistant_message', text: 'stale' } }] })
    await pQuiet1

    const items = useConversation.getState().subTimelines[subTimelineKey('live', 'sub-1')]?.items ?? []
    expect(items).toHaveLength(1)
    expect(items[0]?.kind === 'assistant' && items[0].text).toBe('fresh')
  })

  it('removes native sub-agents via deleteSubagent and cleanupSettledSubagents and clears openSub', async () => {
    const req = vi.spyOn(client, 'request').mockImplementation(async (type, payload) => {
      if (type === 'agent.provider_subagents.delete.request') {
        if ((payload as { all?: boolean }).all) {
          return { parentAgentId: 'p1', deletedIds: ['s2'], skippedRunningIds: ['s3'], remaining: 1 }
        }
        return { parentAgentId: 'p1', deletedIds: ['s1'], skippedRunningIds: [], remaining: 2 }
      }
      return {}
    })

    useConversation.setState({
      subagents: {
        p1: [
          { id: 's1', parentId: 'p1', title: 'Done 1', subtitle: 'self', status: 'completed' },
          { id: 's2', parentId: 'p1', title: 'Done 2', subtitle: 'self', status: 'canceled' },
          { id: 's3', parentId: 'p1', title: 'Live', subtitle: 'self', status: 'running' },
        ],
      },
      subTimelines: {
        [subTimelineKey('p1', 's1')]: { items: [], loading: false },
        [subTimelineKey('p1', 's2')]: { items: [], loading: false },
      },
      openSub: { parentId: 'p1', id: 's1' },
    })

    expect(await deleteSubagent('p1', 's1')).toBe(true)
    expect(useConversation.getState().subagents.p1?.map((s) => s.id)).toEqual(['s2', 's3'])
    expect(useConversation.getState().openSub).toBeNull()
    expect(useConversation.getState().subTimelines[subTimelineKey('p1', 's1')]).toBeUndefined()

    expect(await cleanupSettledSubagents('p1')).toBe(1)
    expect(useConversation.getState().subagents.p1?.map((s) => s.id)).toEqual(['s3'])
    expect(req).toHaveBeenCalledWith('agent.provider_subagents.delete.request', {
      parentAgentId: 'p1',
      all: true,
    })
  })

  it('wires fork, editFrom, openSubagent pruning, and addFiles upload through the core conversation store', async () => {
    const prevView = useApp.getState().view
    const prevDrafting = useApp.getState().drafting
    const agent = makeAgent({ id: 'a-fork', workspaceId: 'ws-1', title: 'Source chat' })
    const req = vi.spyOn(client, 'request').mockImplementation(async (type) => {
      if (type === 'agent.fork_context.request') {
        return { attachment: { fileName: 'context.md', size: 128 } }
      }
      if (type === 'agent.rewind.request') return {}
      if (type === 'agent.provider_subagents.timeline.get.request') {
        return { rows: [{ item: { type: 'assistant_message', text: 'sub reply' } }] }
      }
      return {}
    })

    useApp.setState({ agents: { [agent.id]: agent } })
    try {
      await fork(agent)
      expect(req).toHaveBeenCalledWith('agent.fork_context.request', { agentId: agent.id })
      expect(useApp.getState().view).toEqual({ kind: 'workspace', workspaceId: 'ws-1' })
      expect(useApp.getState().drafting).toBe('ws-1')
      const forkAtts = attachmentsOf('new:ws-1')
      expect(forkAtts).toHaveLength(1)
      expect(forkAtts[0]).toMatchObject({ kind: 'file', name: 'Source chat', status: 'ready', context: true })

      await keepSent('m-edit', 'edit me', [{ name: 'shot.png', mime: 'image/png', data: 'QUJD' }], [], agent.id)
      const putBack = vi.fn()
      await editFrom(agent, { kind: 'user', messageId: 'm-edit', text: 'edit me' }, putBack)
      expect(req).toHaveBeenCalledWith(
        'agent.rewind.request',
        { agentId: agent.id, messageId: 'm-edit', mode: 'conversation' },
        120_000,
      )
      expect(putBack).toHaveBeenCalledWith({
        text: 'edit me',
        images: [{ name: 'shot.png', mime: 'image/png', data: 'QUJD' }],
        attachments: [],
      })

      openSubagent(agent.id, 'sub-open')
      expect(useConversation.getState().openSub).toEqual({ parentId: agent.id, id: 'sub-open' })
      await vi.waitFor(() =>
        expect(useConversation.getState().subTimelines[subTimelineKey(agent.id, 'sub-open')]?.items).toHaveLength(1),
      )
      useApp.setState({ agents: {} })
      expect(useConversation.getState().openSub).toBeNull()

      const readHuge = vi.fn(async () => new ArrayBuffer(0))
      const huge = {
        name: 'huge.bin',
        type: 'application/octet-stream',
        size: UPLOAD_LIMIT + 1,
        lastModified: Date.now(),
        arrayBuffer: readHuge,
      } as unknown as File
      await addFiles('up-key', [huge])
      expect(readHuge).not.toHaveBeenCalled()
      expect(attachmentsOf('up-key')).toEqual([])

      const small = new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' })
      await addFiles('up-key', [small])
      await vi.waitFor(() =>
        expect(attachmentsOf('up-key')).toEqual([
          expect.objectContaining({ kind: 'file', name: 'notes.txt', status: 'failed' }),
        ]),
      )
    } finally {
      closeSubagent()
      clearAttachments('new:ws-1')
      clearAttachments('up-key')
      useApp.setState({ view: prevView, drafting: prevDrafting, agents: {} })
      useConversation.setState({ sent: {}, sentByText: {}, subTimelines: {} })
    }
  })

  it('excludes attached context from desktop sendFromComposer roleMentions and preserves queued snapshots on steerQueued', async () => {
    const request = vi.spyOn(client, 'request').mockResolvedValue({})
    const prevProviders = useApp.getState().providers
    const prevBehavior = useSettings.getState().sendBehavior
    const provider = (roles: NonNullable<Provider['roles']>): Provider[] => [
      { id: 'codex', label: 'Codex', status: 'ready', enabled: true, signedIn: true, models: [], modes: [], roles },
    ]
    const parent = makeAgent()
    useApp.setState({
      providers: provider([
        { id: 'r-rev', name: 'reviewer', provider: 'codex' },
        { id: 'r-fe', name: '前端开发', provider: 'codex' },
      ]),
      agents: { [parent.id]: parent },
    })
    try {
      addQuote(parent.id, { source: 'Review', text: '@reviewer found a bug' })
      useTimelineUi.setState((s) => ({
        notes: {
          ...s.notes,
          [parent.id]: [{ id: 'n1', quote: 'Ask @reviewer', comment: 'Ping @reviewer', draft: false }],
        },
      }))
      const attached = conversationContext(makeAgent({ id: 'other', title: '和 @reviewer 讨论' }), [
        { kind: 'user', text: '@reviewer old turn' } as never,
      ])
      expect(
        sendFromComposer(parent, `[@reviewer 1.png] 参考 《和 @reviewer 讨论》 请让 @前端开发 看下\n\n${attached}`),
      ).toBe(true)
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      expect(request.mock.calls[0]?.[1]).toMatchObject({ roleMentions: [{ id: 'r-fe', name: '前端开发' }] })

      request.mockClear()
      useSettings.setState({ sendBehavior: 'queue' })
      const running = makeAgent({ status: 'running' })
      useApp.setState({ agents: { [parent.id]: running } })
      expect(sendFromComposer(running, '请让 @reviewer 看下')).toBe(true)
      expect(sendFromComposer(running, '普通词 @lateRole 别触发')).toBe(true)
      const [firstQueued, secondQueued] = useConversation.getState().queues[parent.id]

      useApp.setState({
        providers: provider([
          { id: 'r-rev-v2', name: 'reviewer', provider: 'codex' },
          { id: 'r-late', name: 'lateRole', provider: 'codex' },
        ]),
      })
      request.mockRejectedValueOnce(new Error('Role changed'))
      useConversation.setState((s) => ({ held: { ...s.held, [parent.id]: true } }))
      steerQueued(parent.id, firstQueued.id)
      await vi.waitFor(() =>
        expect(useConversation.getState().queues[parent.id]).toEqual([{ ...firstQueued, failed: true }, secondQueued]),
      )
      expect(useConversation.getState().held[parent.id]).toBe(true)

      request.mockClear()
      unqueue(parent.id, firstQueued.id)
      expect(useConversation.getState().queues[parent.id]).toEqual([secondQueued])
      expect(useConversation.getState().held[parent.id]).toBe(true)

      steerQueued(parent.id, secondQueued.id)
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toEqual([]))
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]?.[1]).toMatchObject({ activeTurnBehavior: 'steer' })
      expect(request.mock.calls[0]?.[1]).not.toHaveProperty('roleMentions')
      expect(useConversation.getState().held[parent.id]).toBe(true)
    } finally {
      useSettings.setState({ sendBehavior: prevBehavior })
      useApp.setState({ providers: prevProviders, agents: {} })
      useConversation.setState({ queues: {}, held: {} })
      useTimelineUi.setState({ notes: {}, quotes: {} })
    }
  })

  it('preserves failed desktop idle and running steer/interrupt sends with attachments, quotes, notes, and conversations without exposing context in composer', async () => {
    const prevProviders = useApp.getState().providers
    const prevBehavior = useSettings.getState().sendBehavior
    const provider = (roles: NonNullable<Provider['roles']>): Provider[] => [
      { id: 'codex', label: 'Codex', status: 'ready', enabled: true, signedIn: true, models: [], modes: [], roles },
    ]
    const parent = makeAgent({ id: 'desk-fail', status: 'idle' })
    const other = makeAgent({ id: 'other-conv', title: '和 @reviewer 讨论' })
    const resolvers: { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }[] = []
    const request = vi.spyOn(client, 'request').mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          resolvers.push({ resolve, reject })
        }),
    )

    useApp.setState({
      providers: provider([{ id: 'r-rev', name: 'reviewer', provider: 'codex' }]),
      agents: { [parent.id]: parent, [other.id]: other },
      drafts: {},
    })
    clearSessions()

    try {
      putAttachments(parent.id, [
        {
          id: 'img-1',
          kind: 'image',
          name: '@reviewer 1.png',
          mime: 'image/png',
          data: 'QUJD',
          url: 'data:image/png;base64,QUJD',
        },
        {
          id: 'file-1',
          kind: 'file',
          name: 'Makefile',
          mime: 'text/plain',
          size: 42,
          status: 'ready',
          file: { fileName: 'Makefile', mimeType: 'text/plain', size: 42, path: '/tmp/Makefile' },
        },
      ])
      addQuote(parent.id, { source: 'Review', provider: 'codex', model: 'gpt-5', text: '@reviewer found a bug' })
      useTimelineUi.setState((s) => ({
        notes: {
          ...s.notes,
          [parent.id]: [
            { quote: 'Ask @reviewer', comment: 'check this', draft: false },
            { quote: 'still drafting', comment: 'wip', draft: true },
          ],
        },
      }))
      const attached = conversationContext(other, [{ kind: 'user', text: '@reviewer old turn' } as never])
      expect(
        sendFromComposer(
          parent,
          `[@reviewer 1.png] [Makefile] 参考 《和 @reviewer 讨论》 请让 @reviewer 看下\n\n${attached}`,
          [{ id: other.id, name: other.title }],
        ),
      ).toBe(true)

      setDraft(parent.id, '用户随后输入的新草稿')
      useApp.setState({
        providers: provider([
          { id: 'r-rev-v2', name: 'reviewer', provider: 'codex' },
          { id: 'r-late', name: 'lateRole', provider: 'codex' },
        ]),
      })

      resolvers.shift()!.reject(new Error('Role ID changed'))
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toHaveLength(1))

      const failed = useConversation.getState().queues[parent.id][0]
      expect(failed.failed).toBe(true)
      expect(failed.roleMentions).toEqual([{ id: 'r-rev', name: 'reviewer' }])
      expect(failed.images).toEqual([{ name: '@reviewer 1.png', mime: 'image/png', data: 'QUJD' }])
      expect(failed.attachments).toEqual([
        { fileName: 'Makefile', mimeType: 'text/plain', size: 42, path: '/tmp/Makefile' },
      ])
      expect(failed.conversations).toEqual([{ id: other.id, name: other.title }])
      expect(useApp.getState().drafts[parent.id]).toBe('用户随后输入的新草稿')
      expect(request).toHaveBeenCalledTimes(1)

      editQueued(parent.id, failed.id)
      expect(useConversation.getState().queues[parent.id]).toEqual([])
      expect(quotesOf(parent.id)).toEqual([
        expect.objectContaining({ source: 'Review', provider: 'codex', model: 'gpt-5', text: '@reviewer found a bug' }),
      ])
      expect(notesOf(parent.id)).toEqual([
        { quote: 'Ask @reviewer', comment: 'check this', draft: false },
        { quote: 'still drafting', comment: 'wip', draft: true },
      ])
      expect(attachmentsOf(parent.id).map((a) => ({ kind: a.kind, name: a.name }))).toEqual([
        { kind: 'image', name: '@reviewer 1.png' },
        { kind: 'file', name: 'Makefile' },
      ])
      const restored = outgoing(stateOf(parent.id)!, conversationLabel)
      expect(restored.text).toContain('@conversation:other-conv')
      expect(restored.text).toContain('用户随后输入的新草稿')
      expect(restored.text).not.toContain('Referenced context:')
      expect(restored.text).not.toContain('Notes on your reply:')
      expect(restored.text).not.toContain('--- The conversation')
      expect(restored.conversations).toEqual([other.id])
      expect(restored.message).toContain('[@reviewer 1.png] [Makefile] 参考 《和 @reviewer 讨论》 请让 @reviewer 看下')
      expect(restored.message).toContain('用户随后输入的新草稿')

      clearAttachments(parent.id)
      useTimelineUi.setState({ notes: {}, quotes: {} })
      setDraft(parent.id, '')
      clearSessions()

      useApp.setState({
        providers: provider([{ id: 'r-rev', name: 'reviewer', provider: 'codex' }]),
        agents: { [parent.id]: makeAgent({ id: parent.id, status: 'running' }), [other.id]: other },
      })
      useSettings.setState({ sendBehavior: 'interrupt' })
      expect(sendFromComposer(makeAgent({ id: parent.id, status: 'running' }), '普通词 @lateRole 中断')).toBe(true)
      useApp.setState({
        providers: provider([
          { id: 'r-rev', name: 'reviewer', provider: 'codex' },
          { id: 'r-late', name: 'lateRole', provider: 'codex' },
        ]),
      })
      resolvers.shift()!.reject(new Error('Rejected'))
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toHaveLength(1))
      const failedInterrupt = useConversation.getState().queues[parent.id][0]
      expect(failedInterrupt).toMatchObject({ text: '普通词 @lateRole 中断', roleMentions: [], failed: true })

      steerQueued(parent.id, failedInterrupt.id)
      expect(request.mock.calls.at(-1)?.[1]).not.toHaveProperty('roleMentions')
      resolvers.shift()!.resolve({})
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toEqual([]))

      useApp.setState({ agents: { [parent.id]: makeAgent({ id: parent.id, status: 'idle' }), [other.id]: other } })
      addQuote(parent.id, { source: 'QuoteOnly', text: 'secret context' })
      expect(sendFromComposer(makeAgent({ id: parent.id, status: 'idle' }), '')).toBe(true)
      resolvers.shift()!.reject(new Error('Offline'))
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toHaveLength(1))
      expect(escapeComposer(makeAgent({ id: parent.id, status: 'idle' }))).toBe(true)
      expect(useConversation.getState().queues[parent.id]).toBeUndefined()
      expect(quotesOf(parent.id)).toEqual([expect.objectContaining({ source: 'QuoteOnly', text: 'secret context' })])
      expect(useApp.getState().drafts[parent.id] ?? '').not.toContain('Referenced context:')
    } finally {
      clearAttachments(parent.id)
      clearSessions()
      useSettings.setState({ sendBehavior: prevBehavior })
      useApp.setState({ providers: prevProviders, agents: {}, drafts: {} })
      useConversation.setState({ queues: {}, held: {}, sendNextAs: null })
      useTimelineUi.setState({ notes: {}, quotes: {} })
    }
  })

  it('pauses desktop queue when editing q1(failed) ahead of q2, keeps q2 behind in-flight edit, preserves images and references on second failure, and respects manual hold vs Take back', async () => {
    const prevBehavior = useSettings.getState().sendBehavior
    const parent = makeAgent({ id: 'desk-edit-hold', status: 'idle' })
    const other = makeAgent({ id: 'desk-ref-conv', title: '和 @reviewer 讨论' })
    const img = { name: '@reviewer 1.png', mime: 'image/png', data: 'QUJD' }
    const file = { fileName: 'spec.md', mimeType: 'text/markdown', size: 24, path: '/tmp/spec.md' }
    const attached = conversationContext(other, [{ kind: 'user', text: 'old turn' } as never])
    const wrappedQ1 = withNotes(
      [{ quote: 'Ask @reviewer', comment: 'check note', draft: false }],
      withQuotes(
        [{ source: 'Review', provider: 'codex', model: 'gpt-5', text: '@reviewer found a bug' }],
        `[@reviewer 1.png] [spec.md] 参考 《和 @reviewer 讨论》 broken q1\n\n${attached}`,
      ),
    )
    const resolvers: { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }[] = []
    const request = vi.spyOn(client, 'request').mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          resolvers.push({ resolve, reject })
        }),
    )
    useApp.setState({ agents: { [parent.id]: parent, [other.id]: other }, drafts: {} })
    clearSessions()

    try {
      useConversation.setState({
        queues: {
          [parent.id]: [
            {
              id: 'q1',
              text: wrappedQ1,
              draft: {
                body: '[@reviewer 1.png] [spec.md] 参考 《和 @reviewer 讨论》 broken q1',
                notes: [{ quote: 'Ask @reviewer', comment: 'check note', draft: false }],
                quotes: [{ source: 'Review', provider: 'codex', model: 'gpt-5', text: '@reviewer found a bug' }],
              },
              images: [img],
              attachments: [file],
              conversations: [{ id: other.id, name: other.title }],
              failed: true,
            },
            { id: 'q2', text: 'queued q2', images: [], attachments: [] },
          ],
        },
        held: { [parent.id]: false },
      })

      editQueued(parent.id, 'q1')
      expect(useConversation.getState().held[parent.id]).toBe(true)
      expect(useConversation.getState().queues[parent.id].map((q) => q.id)).toEqual(['q2'])
      expect(request).not.toHaveBeenCalled()
      expect(attachmentsOf(parent.id).map((a) => ({ kind: a.kind, name: a.name }))).toEqual([
        { kind: 'image', name: '@reviewer 1.png' },
        { kind: 'file', name: 'spec.md' },
      ])
      expect(quotesOf(parent.id)).toEqual([
        expect.objectContaining({ source: 'Review', text: '@reviewer found a bug' }),
      ])
      expect(notesOf(parent.id)).toEqual([{ quote: 'Ask @reviewer', comment: 'check note', draft: false }])
      const restoredFirst = outgoing(stateOf(parent.id)!, conversationLabel)
      expect(restoredFirst.conversations).toEqual([other.id])
      expect(restoredFirst.text).not.toContain('Referenced context:')
      expect(restoredFirst.text).not.toContain('Notes on your reply:')
      expect(restoredFirst.text).not.toContain('--- The conversation')

      const resubmitBody = `${restoredFirst.message.replace('broken q1', 'edited q1 fail')}\n\n${attached}`
      expect(sendFromComposer(parent, resubmitBody, [{ id: other.id, name: other.title }])).toBe(true)
      setDraft(parent.id, 'typing during request')
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]?.[1]).toMatchObject({
        text: expect.stringContaining('edited q1 fail'),
        images: [{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'QUJD' }],
        attachments: [file],
      })
      expect(useConversation.getState().held[parent.id]).toBe(true)

      useApp.setState({
        agents: {
          [parent.id]: makeAgent({ id: parent.id, status: 'idle', updatedAt: '2026-01-02T00:00:00Z' }),
          [other.id]: other,
        },
      })
      await Promise.resolve()
      expect(request).toHaveBeenCalledTimes(1)

      resolvers.shift()!.reject(new Error('Still broken'))
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toHaveLength(2))
      expect(useConversation.getState().queues[parent.id][0]).toMatchObject({
        text: expect.stringContaining('edited q1 fail'),
        images: [img],
        attachments: [file],
        conversations: [{ id: other.id, name: other.title }],
        failed: true,
      })
      expect(useConversation.getState().queues[parent.id][1].id).toBe('q2')
      expect(useConversation.getState().held[parent.id]).toBe(false)
      expect(useApp.getState().drafts[parent.id]).toBe('typing during request')
      useApp.setState({
        agents: {
          [parent.id]: makeAgent({ id: parent.id, status: 'idle', updatedAt: '2026-01-03T00:00:00Z' }),
          [other.id]: other,
        },
      })
      await Promise.resolve()
      expect(request).toHaveBeenCalledTimes(1)

      editQueued(parent.id, useConversation.getState().queues[parent.id][0].id)
      expect(useConversation.getState().held[parent.id]).toBe(true)
      expect(request).toHaveBeenCalledTimes(1)
      expect(attachmentsOf(parent.id).map((a) => ({ kind: a.kind, name: a.name }))).toEqual([
        { kind: 'image', name: '@reviewer 1.png' },
        { kind: 'file', name: 'spec.md' },
      ])
      expect(quotesOf(parent.id)).toEqual([
        expect.objectContaining({ source: 'Review', text: '@reviewer found a bug' }),
      ])
      expect(notesOf(parent.id)).toEqual([{ quote: 'Ask @reviewer', comment: 'check note', draft: false }])
      const restoredSecond = outgoing(stateOf(parent.id)!, conversationLabel)
      expect(restoredSecond.conversations).toEqual([other.id])
      expect(restoredSecond.text).toContain('typing during request')
      expect(restoredSecond.text).not.toContain('Referenced context:')
      expect(restoredSecond.text).not.toContain('Notes on your reply:')
      expect(restoredSecond.text).not.toContain('--- The conversation')

      expect(sendFromComposer(parent, 'edited q1 ok')).toBe(true)
      expect(request).toHaveBeenCalledTimes(2)
      expect(request.mock.calls[1]?.[1]).toMatchObject({
        text: expect.stringContaining('edited q1 ok'),
        images: [{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'QUJD' }],
      })
      expect(useConversation.getState().held[parent.id]).toBe(true)

      resolvers.shift()!.resolve({ agent: { ...parent, status: 'running' } })
      await vi.waitFor(() => expect(useConversation.getState().held[parent.id]).toBe(false))
      expect(request).toHaveBeenCalledTimes(2)
      useApp.setState((s) => ({ agents: { ...s.agents, [parent.id]: { ...parent } } }))
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
      expect(request.mock.calls[2]?.[1]).toMatchObject({ text: 'queued q2' })
      resolvers.shift()!.resolve({ agent: { ...parent, status: 'running' } })
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id]).toEqual([]))
      useApp.setState((s) => ({ agents: { ...s.agents, [parent.id]: { ...parent } } }))

      useConversation.setState({
        queues: {
          [parent.id]: [
            { id: 'mf1', text: 'manual q1', images: [], attachments: [], failed: true },
            { id: 'mq2', text: 'manual q2', images: [], attachments: [] },
          ],
        },
        held: { [parent.id]: false },
      })
      holdQueue(parent.id, true)
      editQueued(parent.id, 'mf1')
      expect(sendFromComposer(parent, 'manual q1 fail')).toBe(true)
      resolvers.shift()!.reject(new Error('Still failing'))
      await vi.waitFor(() => expect(useConversation.getState().queues[parent.id][0]?.text).toBe('manual q1 fail'))
      expect(useConversation.getState().held[parent.id]).toBe(true)
      const beforeTakeBack = request.mock.calls.length
      unqueue(parent.id, useConversation.getState().queues[parent.id][0].id)
      await Promise.resolve()
      expect(useConversation.getState().held[parent.id]).toBe(true)
      expect(useConversation.getState().queues[parent.id].map((q) => q.id)).toEqual(['mq2'])
      expect(request).toHaveBeenCalledTimes(beforeTakeBack)
    } finally {
      clearAttachments(parent.id)
      clearSessions()
      useSettings.setState({ sendBehavior: prevBehavior })
      useApp.setState({ agents: {}, drafts: {} })
      useConversation.setState({ queues: {}, held: {}, sendNextAs: null })
      useTimelineUi.setState({ notes: {}, quotes: {} })
    }
  })
})
