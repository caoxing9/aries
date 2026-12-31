import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'

vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({ keepPictures: () => {} }))

import { conversationMentions, roleMentionsOf } from '@aries/core/mentions'
import type { Agent, Provider } from '@aries/core/model'
import type { Session } from '@aries/core/session'

const store = await import('./store')
const {
  OBJECT,
  MAX_KEPT_ATTACHMENTS,
  MAX_SUB_TIMELINES,
  useChat,
  setDraft,
  draftTyped,
  insertChips,
  insertText,
  insertSaid,
  pickMention,
  pickConversation,
  conversationsComing,
  editQueued,
  firstMessage,
  holdQueue,
  queuedWords,
  messageOf,
  chipsFromNames,
  addImage,
  addFile,
  noteCaret,
  attachmentsOf,
  mentionPath,
  removeFromQueue,
  sendFromComposer,
  setDefaultBehavior,
  steerNow,
  bindSession,
  pruneAgentChatState,
  cleanupSettledSubagents,
  deleteSubagent,
  subTimelineKey,
  watchSubTimeline,
  loadSubTimeline,
} = store

const K = 'agent-1'
const image = (name: string) => ({ name, mime: 'image/png', data: 'AAAA', uri: 'file:///tmp/x.png' })

beforeEach(() => {
  useChat.setState({ attachments: {}, drafts: {}, chips: {}, carets: {} })
  noteCaret(K, 0)
})

describe('a draft with chips', () => {
  it('puts a picture where the caret is and names it there in the message', () => {
    setDraft(K, 'look at  please')
    noteCaret(K, 8)
    addImage(K, image('shot.png'))
    const s = useChat.getState()
    expect(s.drafts[K]).toBe(`look at ${OBJECT} please`)
    expect(s.chips[K]).toHaveLength(1)
    expect(s.carets[K]).toBe(9)
    expect(messageOf(K)).toBe('look at [shot.png] please')
  })

  it('lets go of an attachment whose chip is deleted, and takes it back on undo', () => {
    addImage(K, image('a.png'))
    const [chip] = useChat.getState().chips[K]
    draftTyped(K, '', [])
    expect(attachmentsOf(K)).toHaveLength(0)
    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K).map((a) => a.name)).toEqual(['a.png'])
  })

  it('keeps the attachments in the order of their chips', () => {
    addImage(K, image('one.png'))
    addImage(K, image('two.png'))
    const [a, b] = useChat.getState().chips[K]
    draftTyped(K, `${OBJECT} ${OBJECT}`, [b, a])
    expect(attachmentsOf(K).map((x) => x.name)).toEqual(['two.png', 'one.png'])
    expect(messageOf(K)).toBe('[two.png] [one.png]')
  })

  it('turns a picked path into a chip that sends as @path', () => {
    setDraft(K, 'see @sr and')
    pickMention(K, 4, 7, 'src/components', true)
    expect(useChat.getState().drafts[K]).toBe(`see ${OBJECT} and`)
    expect(messageOf(K)).toBe('see @src/components and')
  })

  it('keeps chips when words are put around them', () => {
    addImage(K, image('a.png'))
    noteCaret(K, 0)
    insertText(K, 'before ')
    expect(useChat.getState().drafts[K]).toBe(`before ${OBJECT}`)
    expect(useChat.getState().chips[K]).toHaveLength(1)
    expect(messageOf(K)).toBe('before [a.png]')
  })

  it('drops the chips a replaced text has no room for', () => {
    addImage(K, image('a.png'))
    setDraft(K, 'just words')
    expect(useChat.getState().chips[K]).toEqual([])
    expect(attachmentsOf(K)).toEqual([])
  })

  it('takes object characters out of pasted words', () => {
    insertText(K, `x${OBJECT}y`)
    expect(useChat.getState().drafts[K]).toBe('xy')
  })

  it('puts what was dictated at the caret, spaced from a word before it and run on after Chinese', () => {
    setDraft(K, 'fix it')
    noteCaret(K, 3)
    insertSaid(K, 'the test and')
    expect(useChat.getState().drafts[K]).toBe('fix the test and it')
    expect(useChat.getState().carets[K]).toBe(16)
    setDraft(K, '改一下')
    noteCaret(K, 3)
    insertSaid(K, 'composer 的状态')
    expect(useChat.getState().drafts[K]).toBe('改一下composer 的状态')
  })
})

describe('a queued message back in the box', () => {
  it('gives each named attachment its chip again, the rest at the end', () => {
    const out = chipsFromNames('see [a.png] and [b.md] and [zz]', [
      { id: '1', name: 'a.png' },
      { id: '2', name: 'b.md' },
      { id: '3', name: 'c.png' },
    ])
    expect(out.text).toBe(`see ${OBJECT} and ${OBJECT} and [zz] ${OBJECT}`)
    expect(out.keys).toEqual(['a:1', 'a:2', 'a:3'])
  })
})

describe('insertChips', () => {
  it('goes in at a given place', () => {
    setDraft(K, 'ab')
    insertChips(K, ['m:f:x', 'm:d:y'], 1)
    expect(useChat.getState().drafts[K]).toBe(`a${OBJECT}${OBJECT}b`)
    expect(messageOf(K)).toBe('a@x@yb')
  })
})

describe('an @ chip opened', () => {
  it('is its path within the workspace, a folder without its trailing slash', () => {
    expect(mentionPath('/w/aries', 'src/app.ts')).toBe('src/app.ts')
    expect(mentionPath('/w/aries/', '/w/aries/src/app.ts')).toBe('src/app.ts')
    expect(mentionPath('/w/aries', 'mobile/src/')).toBe('mobile/src')
    expect(mentionPath(undefined, 'docs/')).toBe('docs')
    expect(mentionPath('/w/aries', '/w/aries/')).toBe('.')
    expect(mentionPath('/w/aries', '/w/aries-2/x.ts')).toBe('/w/aries-2/x.ts')
  })
})

describe('attachment undo cache bounds and session reset', () => {
  it('caps kept undo attachments to MAX_KEPT_ATTACHMENTS using LRU eviction', () => {
    const chips: string[] = []
    for (let i = 0; i < MAX_KEPT_ATTACHMENTS + 5; i++) {
      addImage(K, image(`img-${i}.png`))
      const chip = useChat.getState().chips[K].at(-1)!
      chips.push(chip)
      draftTyped(K, '', [])
    }

    for (let i = 0; i < 5; i++) {
      draftTyped(K, OBJECT, [chips[i]])
      expect(attachmentsOf(K)).toHaveLength(0)
    }

    draftTyped(K, OBJECT, [chips[5]])
    expect(attachmentsOf(K).map((a) => a.name)).toEqual(['img-5.png'])
    draftTyped(K, OBJECT, [chips[MAX_KEPT_ATTACHMENTS + 4]])
    expect(attachmentsOf(K).map((a) => a.name)).toEqual([`img-${MAX_KEPT_ATTACHMENTS + 4}.png`])
  })

  it('does not stash sent base64 image payloads into kept when sending from composer', () => {
    const sendMessage = vi.fn(async () => true)
    bindSession({
      client: { request: vi.fn(async () => ({})) },
      onServiceEvent: () => () => {},
      store: { subscribe: () => () => {}, getState: () => ({ agents: {} }) },
      sendMessage,
    } as unknown as Session)

    addImage(K, image('secret.png'))
    const [chip] = useChat.getState().chips[K]
    const agent = {
      id: K,
      workspaceId: 'w1',
      title: 'Test',
      provider: 'claude',
      cwd: '/tmp',
      modes: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      lastUserMessageAt: '2026-01-01T00:00:00Z',
      status: 'idle',
      requiresAttention: false,
      archived: false,
      pinned: false,
      pending: [],
    } as Agent

    expect(sendFromComposer(agent)).toBe(true)
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(attachmentsOf(K)).toHaveLength(0)

    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K)).toHaveLength(0)
    bindSession(null)
  })

  it('clears kept undo attachments on host switch via bindSession', () => {
    addImage(K, image('host-a.png'))
    const [chip] = useChat.getState().chips[K]
    draftTyped(K, '', [])
    bindSession(null)
    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K)).toHaveLength(0)
  })
})

describe('sub-agent timeline watching and LRU eviction', () => {
  it('only refreshes actively watched sub-agents on update events and evicts closed ones past MAX_SUB_TIMELINES', async () => {
    const handlers = new Map<string, (p: Record<string, unknown>) => void>()
    const request = vi.fn(async () => ({ rows: [] }))
    bindSession({
      client: { request },
      onServiceEvent: (type: string, fn: (p: Record<string, unknown>) => void) => {
        handlers.set(type, fn)
        return () => handlers.delete(type)
      },
      store: { subscribe: () => () => {}, getState: () => ({ agents: {} }) },
    } as unknown as Session)

    const unwatch1 = watchSubTimeline('parent-1', 'sub-1')
    await loadSubTimeline('parent-1', 'sub-1')
    request.mockClear()

    handlers.get('agent.provider_subagents.update')?.({
      kind: 'upsert',
      subagent: { id: 'sub-1', parentAgentId: 'parent-1', status: 'running', title: 'S1' },
    })
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)

    request.mockClear()
    handlers.get('agent.provider_subagents.update')?.({
      kind: 'upsert',
      subagent: { id: 'sub-1', parentAgentId: 'parent-2', status: 'running', title: 'Other parent S1' },
    })
    await Promise.resolve()
    expect(request).not.toHaveBeenCalled()

    unwatch1()
    request.mockClear()
    handlers.get('agent.provider_subagents.update')?.({
      kind: 'upsert',
      subagent: { id: 'sub-1', parentAgentId: 'parent-1', status: 'running', title: 'S1' },
    })
    await Promise.resolve()
    expect(request).not.toHaveBeenCalled()

    const unwatchProtected = watchSubTimeline('parent-1', 'sub-protected')
    await loadSubTimeline('parent-1', 'sub-protected')
    for (let i = 0; i < MAX_SUB_TIMELINES + 4; i++) {
      await loadSubTimeline('parent-1', `closed-${i}`)
    }
    const keys = Object.keys(useChat.getState().subTimelines)
    expect(keys).toHaveLength(MAX_SUB_TIMELINES)
    expect(keys).toContain(subTimelineKey('parent-1', 'sub-protected'))
    expect(keys).not.toContain(subTimelineKey('parent-1', 'sub-1'))
    expect(keys).not.toContain(subTimelineKey('parent-1', 'closed-0'))
    expect(keys).toContain(subTimelineKey('parent-1', `closed-${MAX_SUB_TIMELINES + 3}`))

    unwatchProtected()
    bindSession(null)
  })

  it('isolates sub-timelines with the same subagent id under different parents', async () => {
    const request = vi.fn(async (_type: string, body: Record<string, unknown>) => ({
      rows: [{ item: { type: 'assistant_message', text: `from ${String(body.parentAgentId)}` } }],
    }))
    bindSession({
      client: { request },
      onServiceEvent: () => () => {},
      store: { subscribe: () => () => {}, getState: () => ({ agents: {} }) },
    } as unknown as Session)

    await loadSubTimeline('parent-a', 'shared-id')
    await loadSubTimeline('parent-b', 'shared-id')

    expect(useChat.getState().subTimelines[subTimelineKey('parent-a', 'shared-id')]?.items).toEqual([
      { kind: 'assistant', text: 'from parent-a' },
    ])
    expect(useChat.getState().subTimelines[subTimelineKey('parent-b', 'shared-id')]?.items).toEqual([
      { kind: 'assistant', text: 'from parent-b' },
    ])

    bindSession(null)
  })

  it('removes native sub-agents on remove events and delete/cleanup requests', async () => {
    const handlers = new Map<string, (payload: Record<string, unknown>) => void>()
    const request = vi.fn(async (type: string, payload: Record<string, unknown>) => {
      if (type === 'agent.provider_subagents.delete.request') {
        if (payload.all) return { parentAgentId: 'p1', deletedIds: ['s2'], remaining: 1 }
        return { parentAgentId: 'p1', deletedIds: ['s1'], remaining: 2 }
      }
      return {}
    })
    bindSession({
      client: { request },
      onServiceEvent: (type: string, fn: (payload: Record<string, unknown>) => void) => {
        handlers.set(type, fn)
        return () => handlers.delete(type)
      },
      store: { subscribe: () => () => {}, getState: () => ({ agents: {} }) },
    } as unknown as Session)

    useChat.setState({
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
    })

    expect(await deleteSubagent('p1', 's1')).toBe(true)
    expect(useChat.getState().subagents.p1?.map((s) => s.id)).toEqual(['s2', 's3'])
    expect(useChat.getState().subTimelines[subTimelineKey('p1', 's1')]).toBeUndefined()

    expect(await cleanupSettledSubagents('p1')).toBe(1)
    expect(useChat.getState().subagents.p1?.map((s) => s.id)).toEqual(['s3'])
    expect(useChat.getState().subTimelines[subTimelineKey('p1', 's2')]).toBeUndefined()

    handlers.get('agent.provider_subagents.update')?.({
      kind: 'remove',
      parentAgentId: 'p1',
      subagentIds: ['s3'],
    })
    expect(useChat.getState().subagents.p1).toEqual([])

    bindSession(null)
  })
})

describe('mobile adapter upload settlement and agent pruning', () => {
  it('updates kept undo cache when a file upload settles after its chip was removed', async () => {
    const handlers = new Map<string, (payload: Record<string, unknown>) => void>()
    const sent: { type: string; body: Record<string, unknown> }[] = []
    bindSession({
      client: {
        state: { status: 'open', hostname: 'mac', version: '1.0.0' },
        send: vi.fn((type: string, body: Record<string, unknown>) => sent.push({ type, body })),
        sendBinary: vi.fn(),
        request: vi.fn(async () => ({})),
      },
      onServiceEvent: (type: string, fn: (payload: Record<string, unknown>) => void) => {
        handlers.set(type, fn)
        return () => handlers.delete(type)
      },
      store: { subscribe: () => () => {}, getState: () => ({ agents: {} }) },
    } as unknown as Session)

    const uploading = addFile(K, { name: 'notes.txt', mime: 'text/plain', bytes: new Uint8Array([1, 2, 3]) })
    const [chip] = useChat.getState().chips[K]
    const requestId = String(sent[0]?.body.requestId ?? '')
    expect(chip).toBe(`a:${requestId}`)

    draftTyped(K, '', [])
    expect(attachmentsOf(K)).toHaveLength(0)

    const file = { id: 'srv-1', fileName: 'notes.txt', size: 3 }
    handlers.get('file.upload.response')?.({ requestId, file })
    await uploading

    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K)).toEqual([expect.objectContaining({ id: requestId, kind: 'file', status: 'ready', file })])

    bindSession(null)
  })

  it('prunes mobile draft/chip/caret/kept state alongside core state on pruneAgentChatState', () => {
    addImage(K, image('prune.png'))
    const [chip] = useChat.getState().chips[K]
    useChat.setState((s) => ({
      subagents: { ...s.subagents, [K]: [{ id: 's1', parentId: K, title: 'S1', subtitle: '', status: 'completed' }] },
      subTimelines: { ...s.subTimelines, [subTimelineKey(K, 's1')]: { items: [], loading: false } },
    }))

    pruneAgentChatState(K)
    const state = useChat.getState()
    expect(K in state.drafts).toBe(false)
    expect(K in state.chips).toBe(false)
    expect(K in state.carets).toBe(false)
    expect(K in state.attachments).toBe(false)
    expect(K in state.subagents).toBe(false)
    expect(subTimelineKey(K, 's1') in state.subTimelines).toBe(false)

    draftTyped(K, OBJECT, [chip])
    expect(attachmentsOf(K)).toHaveLength(0)
  })
})

describe('another conversation mentioned', () => {
  const agent = (id: string, title: string, status = 'idle') =>
    ({ id, title, status, provider: 'claude', cwd: '/w', pending: [], updatedAt: '1' }) as unknown as Agent

  function bind(status = 'idle', providers: Provider[] = []) {
    const state = {
      agents: { [K]: agent(K, 'Here', status), other: agent('other', 'Fix login') } as Record<string, Agent>,
      providers,
      timelines: {} as Record<string, unknown>,
    }
    let arrive = () => {}
    const loadTimeline = vi.fn(
      (id: string) =>
        new Promise<void>((resolve) => {
          arrive = () => {
            state.timelines[id] = { items: [{ kind: 'user', text: 'the button is dead' }] }
            resolve()
          }
        }),
    )
    const sendMessage = vi.fn(async (_id: string, _text: string, _extra?: Record<string, unknown>) => true)
    bindSession({
      client: { request: vi.fn(async () => ({})) },
      onServiceEvent: () => () => {},
      store: { subscribe: () => () => {}, getState: () => state },
      loadTimeline,
      sendMessage,
    } as unknown as Session)
    return { state, loadTimeline, sendMessage, arrive: () => arrive() }
  }

  it('is a chip, sent as its name with its words after the message', async () => {
    const s = bind()
    setDraft(K, 'see @fix')
    pickConversation(K, 4, 8, 'other')
    expect(useChat.getState().chips[K]).toEqual(['c:other'])
    expect(messageOf(K)).toBe('see 《Fix login》 ')
    expect(s.loadTimeline).toHaveBeenCalledWith('other', { quiet: true })

    const coming = conversationsComing(K)
    expect(coming).not.toBeNull()
    s.arrive()
    await coming
    expect(conversationsComing(K)).toBeNull()
    expect(s.loadTimeline).toHaveBeenCalledTimes(1)

    expect(sendFromComposer(s.state.agents[K])).toBe(true)
    const text = s.sendMessage.mock.calls[0][1]
    expect(text.startsWith('see 《Fix login》\n\n--- The conversation "Fix login" (claude in /w)')).toBe(true)
    expect(text).toContain('[user] the button is dead')
    expect(text).toContain('Aries conversation id: other')
    expect(useChat.getState().chips[K]).toEqual([])
    bindSession(null)
  })

  it('does not hold a message for long when the words do not come', async () => {
    vi.useFakeTimers()
    try {
      const s = bind()
      setDraft(K, '@')
      pickConversation(K, 0, 1, 'other')
      const coming = conversationsComing(K)
      await vi.advanceTimersByTimeAsync(5_000)
      await coming
      sendFromComposer(s.state.agents[K])
      expect(s.sendMessage.mock.calls[0][1]).toContain('(None of its messages are at hand here.)')
    } finally {
      vi.useRealTimers()
      bindSession(null)
    }
  })

  it('goes with the first message of a new conversation', async () => {
    const s = bind()
    setDraft(K, '@')
    pickConversation(K, 0, 1, 'other')
    s.arrive()
    await conversationsComing(K)
    expect(firstMessage(K)?.prompt).toMatch(/^《Fix login》\n\n--- The conversation "Fix login"/)
    bindSession(null)
  })

  it('comes back as a chip when a queued message is edited, without its words', async () => {
    const s = bind('running')
    useChat.setState({ sendNextAs: 'queue', queues: {} })
    setDraft(K, 'as in @')
    pickConversation(K, 6, 7, 'other')
    s.arrive()
    await conversationsComing(K)
    sendFromComposer(s.state.agents[K])
    const [item] = useChat.getState().queues[K]
    expect(item.text).toContain('the button is dead')
    expect(queuedWords(item)).toBe('as in 《Fix login》')
    editQueued(K, item.id)
    expect(useChat.getState().drafts[K]).toBe(`as in ${OBJECT}`)
    expect(useChat.getState().chips[K]).toEqual(['c:other'])
    bindSession(null)
  })

  it('is left out when it is not on this computer', () => {
    bind()
    draftTyped(K, `see ${OBJECT}`, ['c:elsewhere'])
    expect(messageOf(K)).toBe('see ')
    expect(conversationsComing(K)).toBeNull()
    bindSession(null)
  })

  it('keeps attached-conversation mentions out of roleMentions and preserves failed queued items on steerNow', async () => {
    const provider = (roles: NonNullable<Provider['roles']>): Provider[] => [
      { id: 'codex', label: 'Codex', status: 'ready', enabled: true, signedIn: true, models: [], modes: [], roles },
    ]
    const initial = provider([
      { id: 'r-rev', name: 'reviewer', provider: 'codex' },
      { id: 'r-fe', name: '前端开发', provider: 'codex' },
    ])
    const s = bind('idle', initial)
    s.state.agents.other = agent('other', '和 @reviewer 讨论')
    s.state.timelines.other = { items: [{ kind: 'user', text: '@reviewer old turn' }] }
    try {
      addImage(K, image('@reviewer 1.png'))
      insertText(K, ' @codex @前端开发 看下截图 ')
      const end = (useChat.getState().drafts[K] ?? '').length
      pickConversation(K, end, end, 'other')
      const draftNoObj = (useChat.getState().drafts[K] ?? '').replaceAll(OBJECT, '')
      expect(conversationMentions(messageOf(K), draftNoObj, initial, attachmentsOf(K), true)).toEqual({
        direct: null,
        issue: undefined,
      })

      expect(sendFromComposer(s.state.agents[K])).toBe(true)
      const [sentAgentId, sentText, sentExtra] = s.sendMessage.mock.calls[0]
      expect(sentAgentId).toBe(K)
      expect(sentText).toContain('[@reviewer 1.png] @codex @前端开发 看下截图 《和 @reviewer 讨论》')
      expect(sentExtra?.images).toEqual([{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'AAAA' }])
      expect(roleMentionsOf(sentText, initial)).toEqual([{ id: 'r-fe', name: '前端开发' }])

      s.sendMessage.mockClear()
      const running = agent(K, 'Here', 'running')
      s.state.agents[K] = running
      useChat.setState({ queues: {} })

      useChat.setState({ sendNextAs: 'queue' })
      addImage(K, image('@reviewer 1.png'))
      insertText(K, ' 请让 @reviewer 看下 ')
      const pos = (useChat.getState().drafts[K] ?? '').length
      pickConversation(K, pos, pos, 'other')
      expect(sendFromComposer(running)).toBe(true)

      useChat.setState({ sendNextAs: 'queue' })
      setDraft(K, '普通词 @lateRole 别触发')
      expect(sendFromComposer(running)).toBe(true)

      const [firstQueued, secondQueued] = useChat.getState().queues[K]
      s.state.providers = provider([
        { id: 'r-rev-v2', name: 'reviewer', provider: 'codex' },
        { id: 'r-late', name: 'lateRole', provider: 'codex' },
      ])

      s.sendMessage.mockResolvedValueOnce(false)
      steerNow(running, firstQueued.id)
      await Promise.resolve()
      await Promise.resolve()
      expect(s.sendMessage).toHaveBeenNthCalledWith(
        1,
        K,
        expect.stringContaining('请让 @reviewer 看下'),
        expect.objectContaining({
          activeTurnBehavior: 'steer',
          roleMentions: [{ id: 'r-rev', name: 'reviewer' }],
        }),
      )
      expect(useChat.getState().queues[K]).toEqual([{ ...firstQueued, failed: true }, secondQueued])

      editQueued(K, firstQueued.id)
      expect(useChat.getState().queues[K]).toEqual([secondQueued])
      expect(useChat.getState().chips[K]).toEqual([expect.stringMatching(/^a:/), 'c:other'])
      expect(attachmentsOf(K).map((a) => a.name)).toEqual(['@reviewer 1.png'])

      steerNow(running, secondQueued.id)
      await Promise.resolve()
      await Promise.resolve()
      expect(s.sendMessage).toHaveBeenNthCalledWith(
        2,
        K,
        '普通词 @lateRole 别触发',
        expect.objectContaining({ activeTurnBehavior: 'steer', roleMentions: [] }),
      )
      expect(useChat.getState().queues[K]).toEqual([])
    } finally {
      useChat.setState({ queues: {}, held: {}, sendNextAs: null })
      bindSession(null)
    }
  })

  it('preserves failed mobile idle and running steer/interrupt sends with image, uploaded file, conversation, and role snapshot without overwriting new drafts', async () => {
    const provider = (roles: NonNullable<Provider['roles']>): Provider[] => [
      { id: 'codex', label: 'Codex', status: 'ready', enabled: true, signedIn: true, models: [], modes: [], roles },
    ]
    const initial = provider([{ id: 'r-rev', name: 'reviewer', provider: 'codex' }])
    const resolves: ((ok: boolean) => void)[] = []
    const state = {
      agents: { [K]: agent(K, 'Here', 'idle'), other: agent('other', '和 @reviewer 讨论') } as Record<string, Agent>,
      providers: initial,
      timelines: { other: { items: [{ kind: 'user', text: '@reviewer old turn' }] } } as Record<string, unknown>,
    }
    const sendMessage = vi.fn(() => new Promise<boolean>((resolve) => resolves.push(resolve)))
    bindSession({
      client: { request: vi.fn(async () => ({})) },
      onServiceEvent: () => () => {},
      store: { subscribe: () => () => {}, getState: () => state },
      loadTimeline: vi.fn(async () => {}),
      sendMessage,
    } as unknown as Session)

    try {
      addImage(K, image('@reviewer 1.png'))
      const fileAtt = {
        id: 'file-ready',
        kind: 'file' as const,
        name: 'spec.md',
        mime: 'text/markdown',
        size: 16,
        status: 'ready' as const,
        file: { fileName: 'spec.md', mimeType: 'text/markdown', size: 16, path: '/tmp/spec.md' },
      }
      useChat.setState((s) => ({ attachments: { ...s.attachments, [K]: [...(s.attachments[K] ?? []), fileAtt] } }))
      insertChips(K, [`a:${fileAtt.id}`])
      insertText(K, ' 请让 @reviewer 看 ')
      const end = (useChat.getState().drafts[K] ?? '').length
      pickConversation(K, end, end, 'other')

      expect(sendFromComposer(state.agents[K])).toBe(true)
      setDraft(K, '随后输入的新草稿')
      state.providers = provider([
        { id: 'r-rev-v2', name: 'reviewer', provider: 'codex' },
        { id: 'r-late', name: 'lateRole', provider: 'codex' },
      ])

      resolves.shift()!(false)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toHaveLength(1))

      const failed = useChat.getState().queues[K][0]
      expect(failed.failed).toBe(true)
      expect(failed.roleMentions).toEqual([{ id: 'r-rev', name: 'reviewer' }])
      expect(failed.images).toEqual([{ name: '@reviewer 1.png', mime: 'image/png', data: 'AAAA' }])
      expect(failed.attachments).toEqual([fileAtt.file])
      expect(failed.conversations).toEqual([{ id: 'other', name: '和 @reviewer 讨论' }])
      expect(useChat.getState().drafts[K]).toBe('随后输入的新草稿')

      editQueued(K, failed.id)
      expect(useChat.getState().queues[K]).toEqual([])
      expect(useChat.getState().drafts[K]).toContain('随后输入的新草稿')
      expect(useChat.getState().drafts[K]).not.toContain('--- The conversation')
      expect(useChat.getState().chips[K]).toEqual([
        expect.stringMatching(/^a:/),
        expect.stringMatching(/^a:/),
        'c:other',
      ])
      expect(attachmentsOf(K).map((a) => a.name)).toEqual(['@reviewer 1.png', 'spec.md'])

      setDraft(K, '')
      state.providers = initial
      state.agents[K] = agent(K, 'Here', 'running')
      setDefaultBehavior(() => 'interrupt')
      setDraft(K, '普通词 @lateRole 中断')
      expect(sendFromComposer(state.agents[K])).toBe(true)
      state.providers = provider([
        { id: 'r-rev', name: 'reviewer', provider: 'codex' },
        { id: 'r-late', name: 'lateRole', provider: 'codex' },
      ])
      resolves.shift()!(false)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toHaveLength(1))
      const failedInterrupt = useChat.getState().queues[K][0]
      expect(failedInterrupt).toMatchObject({ text: '普通词 @lateRole 中断', roleMentions: [], failed: true })

      steerNow(state.agents[K], failedInterrupt.id)
      expect(sendMessage).toHaveBeenLastCalledWith(
        K,
        '普通词 @lateRole 中断',
        expect.objectContaining({ activeTurnBehavior: 'steer', roleMentions: [] }),
      )
      resolves.shift()!(true)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toEqual([]))
    } finally {
      setDefaultBehavior(() => 'steer')
      useChat.setState({ queues: {}, held: {}, sendNextAs: null })
      bindSession(null)
    }
  })

  it('pauses mobile queue while editing q1(failed) ahead of q2, blocks q2 until q1 delivers, preserves images and conversations on second failure, and respects Take back and manual hold', async () => {
    const resolves: ((ok: boolean) => void)[] = []
    const img = { name: '@reviewer 1.png', mime: 'image/png', data: 'AAAA' }
    const file = { fileName: 'spec.md', mimeType: 'text/markdown', size: 16, path: '/tmp/spec.md' }
    const other = agent('other', '和 @reviewer 讨论')
    const state = {
      agents: { [K]: agent(K, 'Here', 'idle'), other } as Record<string, Agent>,
      providers: [] as Provider[],
      timelines: { other: { items: [{ kind: 'user', text: 'old turn' }] } } as Record<string, unknown>,
    }
    const sendMessage = vi.fn(() => new Promise<boolean>((resolve) => resolves.push(resolve)))
    const sessionStore = createStore(() => state)
    const setStatus = (status: string) =>
      sessionStore.setState({ agents: { ...state.agents, [K]: agent(K, 'Here', status) } })
    bindSession({
      client: { request: vi.fn(async () => ({})) },
      onServiceEvent: () => () => {},
      store: sessionStore,
      loadTimeline: vi.fn(async () => {}),
      sendMessage,
    } as unknown as Session)

    try {
      useChat.setState({
        queues: {
          [K]: [
            {
              id: 'q1',
              text: '[@reviewer 1.png] [spec.md] first broken 《和 @reviewer 讨论》\n\n--- The conversation "和 @reviewer 讨论" (claude in /w), which this message refers to:\n[user] old turn\nAries conversation id: other\n---',
              images: [img],
              attachments: [file],
              conversations: [{ id: 'other', name: '和 @reviewer 讨论' }],
              failed: true,
            },
            { id: 'q2', text: 'second queued', images: [], attachments: [] },
          ],
        },
        held: { [K]: false },
      })

      editQueued(K, 'q1')
      expect(useChat.getState().held[K]).toBe(true)
      expect(useChat.getState().queues[K].map((q) => q.id)).toEqual(['q2'])
      expect(sendMessage).not.toHaveBeenCalled()
      expect(attachmentsOf(K).map((a) => a.name)).toEqual(['@reviewer 1.png', 'spec.md'])
      expect(useChat.getState().chips[K]).toEqual([
        expect.stringMatching(/^a:/),
        expect.stringMatching(/^a:/),
        'c:other',
      ])
      expect(useChat.getState().drafts[K]).not.toContain('--- The conversation')

      insertText(K, ' retry')
      expect(sendFromComposer(state.agents[K])).toBe(true)
      setDraft(K, 'user typing while sending')
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage).toHaveBeenLastCalledWith(
        K,
        expect.stringContaining('first broken 《和 @reviewer 讨论》 retry'),
        expect.objectContaining({
          images: [{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'AAAA' }],
          attachments: [file],
        }),
      )
      expect(useChat.getState().held[K]).toBe(true)

      resolves.shift()!(false)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toHaveLength(2))
      expect(useChat.getState().queues[K][0]).toMatchObject({
        text: expect.stringContaining('first broken 《和 @reviewer 讨论》 retry'),
        images: [img],
        attachments: [file],
        conversations: [{ id: 'other', name: '和 @reviewer 讨论' }],
        failed: true,
      })
      expect(useChat.getState().queues[K][1].id).toBe('q2')
      expect(useChat.getState().held[K]).toBe(false)
      expect(useChat.getState().drafts[K]).toBe('user typing while sending')
      expect(sendMessage).toHaveBeenCalledTimes(1)

      editQueued(K, useChat.getState().queues[K][0].id)
      expect(useChat.getState().held[K]).toBe(true)
      expect(attachmentsOf(K).map((a) => a.name)).toEqual(['@reviewer 1.png', 'spec.md'])
      expect(useChat.getState().chips[K]).toEqual([
        expect.stringMatching(/^a:/),
        expect.stringMatching(/^a:/),
        'c:other',
      ])
      expect(useChat.getState().drafts[K]).toContain('user typing while sending')
      expect(useChat.getState().drafts[K]).not.toContain('--- The conversation')
      expect(sendFromComposer(state.agents[K])).toBe(true)
      expect(sendMessage).toHaveBeenCalledTimes(2)
      expect(sendMessage).toHaveBeenLastCalledWith(
        K,
        expect.stringContaining('first broken 《和 @reviewer 讨论》 retry'),
        expect.objectContaining({
          images: [{ name: '@reviewer 1.png', mimeType: 'image/png', data: 'AAAA' }],
          attachments: [file],
        }),
      )
      expect(useChat.getState().held[K]).toBe(true)

      setStatus('running')
      resolves.shift()!(true)
      await vi.waitFor(() => expect(useChat.getState().held[K]).toBe(false))
      expect(sendMessage).toHaveBeenCalledTimes(2)
      setStatus('idle')
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3))
      expect(sendMessage).toHaveBeenLastCalledWith(K, 'second queued', expect.any(Object))
      setStatus('running')
      resolves.shift()!(true)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toEqual([]))
      setStatus('idle')

      useChat.setState({
        queues: {
          [K]: [
            { id: 'tb1', text: 'failed take back', images: [], attachments: [], failed: true },
            { id: 'tb2', text: 'continue after take back', images: [], attachments: [] },
          ],
        },
        held: { [K]: false },
      })
      removeFromQueue(K, 'tb1')
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(4))
      expect(sendMessage).toHaveBeenLastCalledWith(K, 'continue after take back', expect.any(Object))
      resolves.shift()!(true)
      await vi.waitFor(() => expect(useChat.getState().queues[K]).toEqual([]))

      useChat.setState({
        queues: {
          [K]: [
            { id: 'mh1', text: 'manual fail', images: [], attachments: [], failed: true },
            { id: 'mh2', text: 'manual stay paused', images: [], attachments: [] },
          ],
        },
        held: { [K]: false },
      })
      holdQueue(K, true)
      editQueued(K, 'mh1')
      setDraft(K, 'manual edited fail')
      expect(sendFromComposer(state.agents[K])).toBe(true)
      resolves.shift()!(false)
      await vi.waitFor(() => expect(useChat.getState().queues[K][0]?.text).toBe('manual edited fail'))
      expect(useChat.getState().held[K]).toBe(true)
      const callsBeforeRemove = sendMessage.mock.calls.length
      removeFromQueue(K, useChat.getState().queues[K][0].id)
      await Promise.resolve()
      expect(useChat.getState().held[K]).toBe(true)
      expect(useChat.getState().queues[K].map((q) => q.id)).toEqual(['mh2'])
      expect(sendMessage).toHaveBeenCalledTimes(callsBeforeRemove)
    } finally {
      useChat.setState({ queues: {}, held: {}, sendNextAs: null })
      bindSession(null)
    }
  })
})
