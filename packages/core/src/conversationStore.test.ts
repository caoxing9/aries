import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import {
  bracketName,
  queuedContent,
  capRecord,
  FILE_BEGIN,
  FILE_CHUNK,
  FILE_END,
  imagesJson,
  mergeSubTimelineItems,
  type SendBehavior,
  subTimelineKey,
  UPLOAD_LIMIT,
} from './conversation'
import {
  type ChatAttachment,
  commandsKey,
  type ConversationCoreState,
  createConversationStore,
  emptyConversationCore,
} from './conversationStore'
import type { Agent, Provider } from './model'
import { emptySession, type Session, type SessionState } from './session'
import { conversationContext } from './text'
import type { Item } from './timeline'

type Json = Record<string, unknown>

const mkAgent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  workspaceId: 'w1',
  title: `Agent ${id}`,
  provider: 'claude',
  cwd: '/repo',
  modes: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  lastUserMessageAt: '2026-01-01T00:00:00Z',
  status: 'idle',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  ...over,
})

function createMockSession(
  opts: {
    status?: 'open' | 'connecting' | 'closed'
    request?: (type: string, body?: Json, timeoutMs?: number) => Promise<Json>
    sendMessage?: (agentId: string, text: string, extra?: Json) => Promise<boolean>
    agents?: Record<string, Agent>
    providers?: Provider[]
    loaded?: boolean
  } = {},
) {
  const sessionStore = createStore<SessionState>(() => ({
    ...emptySession(),
    agents: opts.agents ?? {},
    providers: opts.providers ?? [],
    loaded: opts.loaded ?? false,
  }))
  const handlers = new Map<string, Set<(payload: Json, type: string) => void>>()
  const sentMessages: { type: string; body: Json }[] = []
  const binaryFrames: Uint8Array[] = []
  const clientState =
    opts.status === 'connecting'
      ? { status: 'connecting' as const, attempt: 1 }
      : opts.status === 'closed'
        ? { status: 'closed' as const, error: 'down', retryInMs: 1000 }
        : { status: 'open' as const, hostname: 'mac', version: '1.0.0' }
  const request = vi.fn(opts.request ?? (async () => ({})))
  const send = vi.fn((type: string, body: Json = {}) => {
    sentMessages.push({ type, body })
  })
  const sendBinary = vi.fn((frame: Uint8Array) => {
    binaryFrames.push(frame)
  })
  const sendMessage = vi.fn(opts.sendMessage ?? (async () => true))
  const cutTimeline = vi.fn()

  const session = {
    store: sessionStore,
    client: {
      state: clientState,
      request,
      send,
      sendBinary,
    },
    sendMessage,
    cutTimeline,
    onServiceEvent(type: string, fn: (payload: Json, eventType: string) => void) {
      const set = handlers.get(type) ?? new Set()
      set.add(fn)
      handlers.set(type, set)
      return () => {
        set.delete(fn)
      }
    },
  } as unknown as Session

  const emit = (type: string, payload: Json) => {
    for (const fn of handlers.get(type) ?? []) fn(payload, type)
  }

  return {
    session,
    sessionStore,
    request,
    send,
    sendBinary,
    sentMessages,
    binaryFrames,
    sendMessage,
    cutTimeline,
    emit,
  }
}

describe('conversation pure helpers', () => {
  it('builds subTimelineKey, bracketName, and imagesJson', () => {
    expect(subTimelineKey('p1', 's1')).toBe('p1:s1')
    expect(bracketName(' [a]\nb.png ')).toBe('a  b.png')
    expect(imagesJson([{ name: '[shot]\n1.png', mime: 'image/png', data: 'AAAA' }])).toEqual([
      { data: 'AAAA', mimeType: 'image/png', name: 'shot  1.png' },
    ])
  })

  it('caps records while keeping keepKey and leaving small records untouched', () => {
    const small = { a: 1, b: 2 }
    expect(capRecord(small, 2)).toBe(small)

    const map: Record<string, number> = {}
    for (let i = 0; i < 25; i++) map[`k-${i}`] = i
    const capped = capRecord(map, 20, 'k-0')
    expect(Object.keys(capped)).toHaveLength(20)
    expect('k-0' in capped).toBe(true)
    expect('k-1' in capped).toBe(false)
    expect('k-5' in capped).toBe(false)
    expect('k-6' in capped).toBe(true)
    expect('k-24' in capped).toBe(true)
  })

  it('merges consecutive assistant and reasoning deltas while dropping blank assistant starts', () => {
    const items: readonly Item[] = [
      { kind: 'assistant', text: '   ' },
      { kind: 'reasoning', text: 'think ' },
      { kind: 'reasoning', text: 'more' },
      { kind: 'assistant', text: 'Hello', at: '2026-01-01T00:00:00Z' },
      { kind: 'assistant', text: ' world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
      { kind: 'assistant', text: 'again', at: '2026-01-01T00:00:02Z' },
      { kind: 'assistant', text: '!' },
    ]
    expect(mergeSubTimelineItems(items)).toEqual([
      { kind: 'reasoning', text: 'think more' },
      { kind: 'assistant', text: 'Hello world', at: '2026-01-01T00:00:01Z' },
      { kind: 'user', text: 'next' },
      { kind: 'assistant', text: 'again!', at: '2026-01-01T00:00:02Z' },
    ])
  })
})

describe('attachments and binary uploadFileBytes', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('supports external extended store adapter, attachment mutations, clear modes, and payloadOf', () => {
    interface Extended extends ConversationCoreState<{ url: string }> {
      extra: string
    }
    const external = createStore<Extended>(() => ({ ...emptyConversationCore<{ url: string }>(), extra: 'ok' }))
    const ctrl = createConversationStore<{ url: string }>({
      store: external,
      notify: () => {},
      defaultBehavior: () => 'steer',
    })
    const img: ChatAttachment<{ url: string }> = {
      id: 'i1',
      kind: 'image',
      name: 'pic.png',
      mime: 'image/png',
      data: 'AA',
      url: 'data:image/png;base64,AA',
    }
    const readyFile: ChatAttachment<{ url: string }> = {
      id: 'f1',
      kind: 'file',
      name: 'doc.txt',
      mime: 'text/plain',
      size: 4,
      status: 'ready',
      file: { id: 'srv-1', fileName: 'doc.txt' },
    }
    const pendingFile: ChatAttachment<{ url: string }> = {
      id: 'f2',
      kind: 'file',
      name: 'up.bin',
      mime: 'application/octet-stream',
      size: 10,
      status: 'uploading',
    }
    ctrl.putAttachments('a1', [img, readyFile, pendingFile])
    expect(external.getState().extra).toBe('ok')
    expect(ctrl.uploading('a1')).toBe(true)
    expect(ctrl.payloadOf(ctrl.attachmentsOf('a1'))).toEqual({
      images: [{ name: 'pic.png', mime: 'image/png', data: 'AA' }],
      attachments: [{ id: 'srv-1', fileName: 'doc.txt' }],
    })

    ctrl.removeAttachment('a1', 'f2')
    expect(ctrl.uploading('a1')).toBe(false)

    ctrl.clearAttachments('a1', 'empty')
    expect(external.getState().attachments.a1).toEqual([])

    ctrl.clearAttachments('a1', 'delete')
    expect('a1' in external.getState().attachments).toBe(false)
  })

  it('uploads bytes over binary frames and settles ready on file.upload.response', async () => {
    const notify = vi.fn()
    const onUploadSettled = vi.fn()
    const onStart = vi.fn()
    const mock = createMockSession()
    const ctrl = createConversationStore({
      notify,
      defaultBehavior: () => 'steer',
      onUploadSettled,
    })
    ctrl.bindSession(mock.session)

    const bytes = new Uint8Array([1, 2, 3, 4])
    const task = ctrl.uploadFileBytes('a1', {
      id: 'up-1',
      name: 'report.pdf',
      mime: 'application/pdf',
      bytes,
      modifiedAt: '2026-01-01T00:00:00.000Z',
      onStart,
    })

    expect(onStart).toHaveBeenCalledWith('up-1', 'report.pdf')
    expect(ctrl.isUploadInFlight('up-1')).toBe(true)
    expect(ctrl.uploading('a1')).toBe(true)
    expect(mock.sentMessages[0]).toEqual({
      type: 'file.upload.request',
      body: {
        requestId: 'up-1',
        fileName: 'report.pdf',
        mimeType: 'application/pdf',
        size: 4,
        modifiedAt: '2026-01-01T00:00:00.000Z',
      },
    })
    expect(mock.binaryFrames.map((f) => f[0])).toEqual([FILE_BEGIN, FILE_CHUNK, FILE_END])

    const serverFile = { id: 'srv-file', fileName: 'report.pdf', size: 4 }
    mock.emit('file.upload.response', { requestId: 'up-1', file: serverFile })
    const res = await task

    expect(res).toEqual({ ok: true, id: 'up-1', file: serverFile })
    expect(ctrl.isUploadInFlight('up-1')).toBe(false)
    expect(ctrl.attachmentsOf('a1')).toEqual([
      {
        id: 'up-1',
        kind: 'file',
        name: 'report.pdf',
        mime: 'application/pdf',
        size: 4,
        status: 'ready',
        file: serverFile,
      },
    ])
    expect(onUploadSettled).toHaveBeenCalledWith({
      key: 'a1',
      id: 'up-1',
      present: true,
      result: { file: serverFile },
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it('rejects files exceeding UPLOAD_LIMIT for both append and skip insert modes', async () => {
    const notify = vi.fn()
    const mock = createMockSession()
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer' })
    ctrl.bindSession(mock.session)

    const oversized = { length: UPLOAD_LIMIT + 1 } as Uint8Array
    const resAppend = await ctrl.uploadFileBytes('a1', {
      id: 'big-1',
      name: 'huge.zip',
      mime: 'application/zip',
      bytes: oversized,
    })
    expect(resAppend.ok).toBe(false)
    expect(ctrl.attachmentsOf('a1')).toEqual([])
    expect(notify).toHaveBeenCalledWith('“huge.zip” is too large to attach', 'error')

    ctrl.putAttachments('a1', [
      {
        id: 'big-2',
        kind: 'file',
        name: 'pre.zip',
        mime: 'application/zip',
        size: UPLOAD_LIMIT + 1,
        status: 'uploading',
      },
    ])
    const resSkip = await ctrl.uploadFileBytes('a1', {
      id: 'big-2',
      name: 'pre.zip',
      mime: 'application/zip',
      bytes: oversized,
      insert: 'skip',
    })
    expect(resSkip.ok).toBe(false)
    expect(ctrl.attachmentsOf('a1')).toEqual([])
    expect(mock.send).not.toHaveBeenCalled()
  })

  it('marks attachment failed and notifies when disconnected', async () => {
    const notify = vi.fn()
    const onUploadSettled = vi.fn()
    const mock = createMockSession({ status: 'connecting' })
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer', onUploadSettled })
    ctrl.bindSession(mock.session)

    const res = await ctrl.uploadFileBytes('a1', {
      id: 'off-1',
      name: 'notes.txt',
      mime: 'text/plain',
      bytes: new Uint8Array([1]),
    })
    expect(res).toEqual({ ok: false, id: 'off-1', error: 'Not connected' })
    expect(ctrl.attachmentsOf('a1')[0]).toMatchObject({ id: 'off-1', status: 'failed' })
    expect(onUploadSettled).toHaveBeenCalledWith({
      key: 'a1',
      id: 'off-1',
      present: true,
      result: { error: 'Not connected' },
    })
    expect(notify).toHaveBeenCalledWith('Could not upload “notes.txt”: Not connected', 'error')
  })

  it('handles rpc_error, removed-while-uploading onUploadSettled, timeout, and orphaned uploads', async () => {
    vi.useFakeTimers()
    const notify = vi.fn()
    const onUploadSettled = vi.fn()
    const mock = createMockSession()
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer', onUploadSettled })
    ctrl.bindSession(mock.session)

    const errTask = ctrl.uploadFileBytes('a1', {
      id: 'err-1',
      name: 'bad.txt',
      mime: 'text/plain',
      bytes: new Uint8Array([1]),
    })
    mock.emit('rpc_error', { requestId: 'err-1', error: 'disk full' })
    expect(await errTask).toEqual({ ok: false, id: 'err-1', error: 'disk full' })
    expect(ctrl.attachmentsOf('a1')[0]).toMatchObject({ id: 'err-1', status: 'failed' })
    expect(notify).toHaveBeenCalledWith('Could not upload “bad.txt”: disk full', 'error')

    notify.mockClear()
    const removedTask = ctrl.uploadFileBytes('a1', {
      id: 'rem-1',
      name: 'gone.txt',
      mime: 'text/plain',
      bytes: new Uint8Array([2]),
    })
    ctrl.removeAttachment('a1', 'rem-1')
    const srvFile = { id: 'srv-rem', fileName: 'gone.txt' }
    mock.emit('file.upload.response', { requestId: 'rem-1', file: srvFile })
    expect(await removedTask).toEqual({ ok: true, id: 'rem-1', file: srvFile })
    expect(onUploadSettled).toHaveBeenLastCalledWith({
      key: 'a1',
      id: 'rem-1',
      present: false,
      result: { file: srvFile },
    })
    expect(notify).not.toHaveBeenCalled()

    const timeoutTask = ctrl.uploadFileBytes('a1', {
      id: 'to-1',
      name: 'slow.bin',
      mime: 'application/octet-stream',
      bytes: new Uint8Array([3]),
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await timeoutTask).toEqual({ ok: false, id: 'to-1', error: 'The upload timed out' })
    expect(notify).toHaveBeenCalledWith('Could not upload “slow.bin”: The upload timed out', 'error')

    const liveTask = ctrl.uploadFileBytes('a1', {
      id: 'live-1',
      name: 'live.bin',
      mime: 'application/octet-stream',
      bytes: new Uint8Array([4]),
    })
    ctrl.putAttachments('a1', [
      {
        id: 'orphan-1',
        kind: 'file',
        name: 'orphan.bin',
        mime: 'application/octet-stream',
        size: 1,
        status: 'uploading',
      },
    ])
    ctrl.putAttachments('new:w1', [
      {
        id: 'orphan-new',
        kind: 'file',
        name: 'new.bin',
        mime: 'application/octet-stream',
        size: 1,
        status: 'uploading',
      },
    ])
    ctrl.markOrphanedUploadsFailed((k) => k.startsWith('new:'))
    expect(ctrl.attachmentsOf('a1').find((a) => a.id === 'live-1')).toMatchObject({ status: 'uploading' })
    expect(ctrl.attachmentsOf('a1').find((a) => a.id === 'orphan-1')).toMatchObject({ status: 'failed' })
    expect(ctrl.attachmentsOf('new:w1').find((a) => a.id === 'orphan-new')).toMatchObject({ status: 'uploading' })

    mock.emit('file.upload.response', { requestId: 'live-1', file: { id: 'ok' } })
    expect((await liveTask).ok).toBe(true)
  })
})

describe('sendOrQueue, deliver, and queue flushing', () => {
  it('delivers immediately when idle, steers or interrupts when running, and notifies hooks', async () => {
    let behavior: SendBehavior = 'steer'
    const onDeliver = vi.fn()
    const onDelivered = vi.fn()
    const mock = createMockSession({ agents: { a1: mkAgent('a1', { status: 'idle' }) } })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => behavior,
      onDeliver,
      onDelivered,
    })
    ctrl.bindSession(mock.session)

    expect(
      ctrl.sendOrQueue(mkAgent('a1', { status: 'idle' }), {
        text: 'hello',
        images: [{ name: 'a.png', mime: 'image/png', data: 'AA' }],
        attachments: [{ fileName: 'spec.md' }],
      }),
    ).toBe('delivered')
    await vi.waitFor(() => expect(onDelivered).toHaveBeenCalledTimes(1))
    expect(onDeliver).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'a1',
        text: 'hello',
        fileNames: ['spec.md'],
      }),
    )
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      'a1',
      'hello',
      expect.objectContaining({ activeTurnBehavior: undefined }),
    )
    expect(onDelivered).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'a1', text: 'hello', ok: true }))

    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), { text: 'steer me', images: [], attachments: [] })
    await vi.waitFor(() => expect(mock.sendMessage).toHaveBeenCalledTimes(2))
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      'a1',
      'steer me',
      expect.objectContaining({ activeTurnBehavior: 'steer' }),
    )

    behavior = 'interrupt'
    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), { text: 'stop now', images: [], attachments: [] })
    await vi.waitFor(() => expect(mock.sendMessage).toHaveBeenCalledTimes(3))
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      'a1',
      'stop now',
      expect.objectContaining({ activeTurnBehavior: 'interrupt' }),
    )

    ctrl.setSendNextAs('steer')
    ctrl.sendOrQueue(mkAgent('a1', { status: 'idle', waitingOnWorkers: 1 }), {
      text: 'waiting',
      images: [],
      attachments: [],
    })
    await vi.waitFor(() => expect(mock.sendMessage).toHaveBeenCalledTimes(4))
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      'a1',
      'waiting',
      expect.objectContaining({ activeTurnBehavior: undefined }),
    )
    expect(ctrl.store.getState().sendNextAs).toBeNull()
  })

  it('queues under queue mode when busy with no pending permissions, bypasses when pending > 0, and respects held and canFlushQueues', async () => {
    let canFlush = true
    const running = mkAgent('a1', { status: 'running' })
    const mock = createMockSession({ agents: { a1: running } })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'queue',
      canFlushQueues: () => canFlush,
    })
    ctrl.bindSession(mock.session)

    expect(
      ctrl.sendOrQueue(running, {
        text: '  queued 1  ',
        images: [],
        attachments: [],
        conversations: [{ id: 'c1', name: 'Other' }],
      }),
    ).toBe('queued')
    expect(ctrl.store.getState().queues.a1).toHaveLength(1)
    expect(ctrl.store.getState().queues.a1[0]).toMatchObject({
      text: 'queued 1',
      conversations: [{ id: 'c1', name: 'Other' }],
    })
    expect(mock.sendMessage).not.toHaveBeenCalled()

    const withPending = mkAgent('a1', {
      status: 'running',
      pending: [{ id: 'perm-1', kind: 'tool', title: 'Run?', description: 'Bash', actions: [] }],
    })
    expect(ctrl.sendOrQueue(withPending, { text: 'urgent', images: [], attachments: [] })).toBe('delivered')
    await vi.waitFor(() => expect(mock.sendMessage).toHaveBeenCalledTimes(1))
    expect(mock.sendMessage).toHaveBeenLastCalledWith(
      'a1',
      'urgent',
      expect.objectContaining({ activeTurnBehavior: 'interrupt' }),
    )

    ctrl.holdQueue('a1', true)
    mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'idle' }) } })
    await Promise.resolve()
    expect(ctrl.store.getState().queues.a1).toHaveLength(1)
    expect(mock.sendMessage).toHaveBeenCalledTimes(1)

    canFlush = false
    ctrl.holdQueue('a1', false)
    await Promise.resolve()
    expect(ctrl.store.getState().queues.a1).toHaveLength(1)
    expect(mock.sendMessage).toHaveBeenCalledTimes(1)

    canFlush = true
    ctrl.flushQueues()
    await vi.waitFor(() => expect(ctrl.store.getState().queues.a1).toEqual([]))
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)
    expect(mock.sendMessage).toHaveBeenLastCalledWith('a1', 'queued 1', expect.any(Object))

    mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'idle', waitingOnWorkers: 2 }) } })
    ctrl.sendOrQueue(mkAgent('a1', { status: 'idle', waitingOnWorkers: 2 }), {
      text: 'after workers',
      images: [],
      attachments: [],
    })
    const qId = ctrl.store.getState().queues.a1[0].id
    ctrl.removeFromQueue('a1', qId)
    expect(ctrl.store.getState().queues.a1).toEqual([])
  })

  it('forwards queued roleMentions snapshots through sendQueued, deduplicates same-id sends, and allows concurrent different items', async () => {
    const resolves: ((ok: boolean) => void)[] = []
    const mock = createMockSession({
      agents: { a1: mkAgent('a1', { status: 'running' }) },
      sendMessage: () => new Promise<boolean>((resolve) => resolves.push(resolve)),
    })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
    ctrl.bindSession(mock.session)
    ctrl.store.setState({
      queues: {
        a1: [
          {
            id: 'q1',
            text: '@reviewer check',
            images: [],
            attachments: [],
            roleMentions: [{ id: 'r1', name: 'reviewer' }],
          },
          { id: 'q2', text: '@later plain', images: [], attachments: [], roleMentions: [] },
        ],
      },
    })

    const p1 = ctrl.sendQueued('a1', 'q1', 'steer')
    expect(await ctrl.sendQueued('a1', 'q1', 'steer')).toBe(false)
    const p2 = ctrl.sendQueued('a1', 'q2', 'steer')
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)
    expect(mock.sendMessage).toHaveBeenNthCalledWith(
      1,
      'a1',
      '@reviewer check',
      expect.objectContaining({ activeTurnBehavior: 'steer', roleMentions: [{ id: 'r1', name: 'reviewer' }] }),
    )
    expect(mock.sendMessage).toHaveBeenNthCalledWith(
      2,
      'a1',
      '@later plain',
      expect.objectContaining({ activeTurnBehavior: 'steer', roleMentions: [] }),
    )
    expect(ctrl.store.getState().queues.a1.map((q) => q.id)).toEqual(['q1', 'q2'])

    resolves.shift()!(true)
    resolves.shift()!(true)
    expect(await p1).toBe(true)
    expect(await p2).toBe(true)
    expect(ctrl.store.getState().queues.a1).toEqual([])

    const p3 = ctrl.deliver('a1', 'direct', [], [])
    resolves.shift()!(true)
    await p3
    expect(mock.sendMessage.mock.calls.at(-1)?.[2]).not.toHaveProperty('roleMentions')
  })

  it('marks failed queued sends in place with full payload, avoids retry loops and cross-session bleed, resumes after removal, and preserves manual hold', async () => {
    const img = { name: '@reviewer 1.png', mime: 'image/png', data: 'AAAA' }
    const file = { fileName: 'spec.md', path: '/tmp/spec.md' }
    const convs = [{ id: 'other', name: '和 @reviewer 讨论' }]
    const providers: Provider[] = [
      {
        id: 'codex',
        label: 'Codex',
        status: 'ready',
        enabled: true,
        signedIn: true,
        models: [],
        modes: [],
        roles: [
          { id: 'r-rev', name: 'reviewer', provider: 'codex' },
          { id: 'r-fe', name: '前端', provider: 'codex' },
        ],
      },
    ]
    const failAgents = new Set(['a1'])
    const mock = createMockSession({
      agents: { a1: mkAgent('a1', { status: 'running' }), a2: mkAgent('a2', { status: 'running' }) },
      providers,
      sendMessage: async (agentId) => !failAgents.has(agentId),
    })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
    ctrl.bindSession(mock.session)

    const attached = conversationContext(mkAgent('other', { title: '和 @reviewer 讨论' }), [])
    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), {
      text: `[@reviewer 1.png] 参考 《和 @reviewer 讨论》 让 @reviewer 看\n\n${attached}`,
      images: [img],
      attachments: [file],
      conversations: convs,
    })
    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), {
      text: '[@reviewer 1.png] 普通消息',
      images: [img],
      attachments: [],
    })
    ctrl.sendOrQueue(mkAgent('a2', { status: 'running' }), {
      text: 'other agent msg',
      images: [],
      attachments: [],
    })

    const [q1, q2] = ctrl.store.getState().queues.a1
    expect(q1.roleMentions).toEqual([{ id: 'r-rev', name: 'reviewer' }])
    expect(q2.roleMentions).toEqual([])

    mock.sessionStore.setState({
      agents: { a1: mkAgent('a1', { status: 'idle' }), a2: mkAgent('a2', { status: 'idle' }) },
    })
    await vi.waitFor(() => {
      expect(mock.sendMessage).toHaveBeenCalledTimes(2)
      expect(ctrl.store.getState().queues.a2).toEqual([])
      expect(ctrl.store.getState().queues.a1).toEqual([{ ...q1, failed: true }, q2])
    })
    expect(ctrl.store.getState().held.a1).toBe(false)

    ctrl.flushQueues()
    mock.sessionStore.setState({
      agents: { a1: mkAgent('a1', { status: 'idle', updatedAt: '2026-01-02T00:00:00Z' }), a2: mkAgent('a2') },
    })
    await Promise.resolve()
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)

    expect(await ctrl.sendQueued('a1', q2.id)).toBe(false)
    expect(ctrl.store.getState().queues.a1).toEqual([
      { ...q1, failed: true },
      { ...q2, failed: true },
    ])
    expect(ctrl.store.getState().queues.a1[1].roleMentions).toEqual([])

    ctrl.holdQueue('a1', true)
    expect(await ctrl.sendQueued('a1', q1.id, 'steer')).toBe(false)
    expect(ctrl.store.getState().held.a1).toBe(true)
    expect(ctrl.store.getState().queues.a1).toEqual([
      { ...q1, failed: true },
      { ...q2, failed: true },
    ])

    failAgents.delete('a1')
    ctrl.removeFromQueue('a1', q1.id)
    await Promise.resolve()
    expect(ctrl.store.getState().held.a1).toBe(true)
    expect(ctrl.store.getState().queues.a1).toEqual([{ ...q2, failed: true }])

    expect(await ctrl.sendQueued('a1', q2.id)).toBe(true)
    expect(ctrl.store.getState().held.a1).toBe(true)
    expect(ctrl.store.getState().queues.a1).toEqual([])

    ctrl.holdQueue('a1', false)
    failAgents.add('a1')
    const runningA1 = mkAgent('a1', { status: 'running' })
    mock.sessionStore.setState({ agents: { a1: runningA1, a2: mkAgent('a2') } })
    ctrl.sendOrQueue(runningA1, { text: 'bad', images: [], attachments: [] })
    ctrl.sendOrQueue(runningA1, { text: 'next', images: [], attachments: [] })
    const [bad, next] = ctrl.store.getState().queues.a1
    const callsBeforeBad = mock.sendMessage.mock.calls.length
    mock.sessionStore.setState({
      agents: { a1: mkAgent('a1', { status: 'idle', updatedAt: '2026-01-03T00:00:00Z' }), a2: mkAgent('a2') },
    })
    await vi.waitFor(() => {
      expect(mock.sendMessage).toHaveBeenCalledTimes(callsBeforeBad + 1)
      expect(ctrl.store.getState().queues.a1).toEqual([{ ...bad, failed: true }, next])
    })
    failAgents.delete('a1')
    ctrl.removeFromQueue('a1', bad.id)
    await vi.waitFor(() => expect(mock.sendMessage).toHaveBeenCalledTimes(callsBeforeBad + 2))
    expect(mock.sendMessage).toHaveBeenLastCalledWith('a1', 'next', expect.objectContaining({ roleMentions: [] }))
    await vi.waitFor(() => expect(ctrl.store.getState().queues.a1).toEqual([]))
  })

  it('ignores in-flight queued settlements after session switch, disconnect, item removal, or agent removal', async () => {
    const resolves: ((ok: boolean) => void)[] = []
    const mock1 = createMockSession({
      agents: { a1: mkAgent('a1', { status: 'running' }), a2: mkAgent('a2', { status: 'running' }) },
      sendMessage: () => new Promise<boolean>((resolve) => resolves.push(resolve)),
    })
    const mock2 = createMockSession({ agents: { a1: mkAgent('a1', { status: 'running' }) } })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
    ctrl.bindSession(mock1.session)

    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), { text: 'from s1', images: [], attachments: [] })
    const q1 = ctrl.store.getState().queues.a1[0]
    const p1 = ctrl.sendQueued('a1', q1.id, 'steer')
    ctrl.bindSession(mock2.session)
    resolves.shift()!(false)
    expect(await p1).toBe(false)
    expect(ctrl.store.getState().queues.a1).toEqual([q1])

    const pending2 = new Promise<boolean>((resolve) => resolves.push(resolve))
    mock2.sendMessage.mockImplementationOnce(() => pending2)
    const p2 = ctrl.sendQueued('a1', q1.id, 'steer')
    ctrl.removeFromQueue('a1', q1.id)
    resolves.shift()!(false)
    expect(await p2).toBe(false)
    expect(ctrl.store.getState().queues.a1).toEqual([])

    ctrl.sendOrQueue(mkAgent('a1', { status: 'running' }), { text: 'before disconnect', images: [], attachments: [] })
    const q2 = ctrl.store.getState().queues.a1[0]
    const pending3 = new Promise<boolean>((resolve) => resolves.push(resolve))
    mock2.sendMessage.mockImplementationOnce(() => pending3)
    const p3 = ctrl.sendQueued('a1', q2.id, 'steer')
    ctrl.bindSession(null)
    resolves.shift()!(false)
    expect(await p3).toBe(false)
    expect(ctrl.store.getState().queues.a1).toEqual([q2])

    ctrl.bindSession(mock1.session)
    ctrl.sendOrQueue(mkAgent('a2', { status: 'running' }), { text: 'before delete', images: [], attachments: [] })
    const q3 = ctrl.store.getState().queues.a2[0]
    const p4 = ctrl.sendQueued('a2', q3.id, 'steer')
    mock1.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'running' }) } })
    resolves.shift()!(false)
    expect(await p4).toBe(false)
    expect(ctrl.store.getState().queues.a2).toBeUndefined()
  })

  function pendingMessages(running = false) {
    const agent = mkAgent('a1', { status: running ? 'running' : 'idle' })
    const resolves: ((ok: boolean) => void)[] = []
    const provider: Provider = {
      id: 'codex',
      label: 'Codex',
      status: 'ready',
      enabled: true,
      signedIn: true,
      models: [],
      modes: [],
      roles: [{ id: 'r1', name: 'reviewer', provider: 'codex' }],
    }
    const mock = createMockSession({
      agents: { a1: agent },
      providers: [provider],
      sendMessage: () => new Promise<boolean>((resolve) => resolves.push(resolve)),
    })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'queue' })
    ctrl.bindSession(mock.session)
    const finish = async (ok: boolean, snapshot?: Partial<Agent>) => {
      if (ok && snapshot) {
        mock.sessionStore.setState((s) => ({
          agents: { ...s.agents, a1: mkAgent('a1', snapshot) },
        }))
      }
      resolves.shift()!(ok)
      await new Promise<void>((done) => setTimeout(done, 0))
    }
    const queue = () => ctrl.store.getState().queues.a1 ?? []
    const held = () => ctrl.store.getState().held.a1
    const payload = {
      text: '请 @reviewer 看 [@reviewer shot][@reviewer notes]',
      images: [{ name: '@reviewer shot', mime: 'image/png', data: 'AAAA' }],
      attachments: [{ fileName: '@reviewer notes', path: '/tmp/notes' }],
      conversations: [{ id: 'c1', name: 'Note' }],
    }
    const next = { id: 'q2', text: 'next', images: [], attachments: [] }
    const setupEdit = (manual = false) => {
      ctrl.store.setState({
        queues: { a1: [{ id: 'q1', ...payload, failed: true }, next] },
        held: { a1: manual },
      })
      expect(ctrl.takeQueuedForEdit('a1', 'q1')).toMatchObject(payload)
      expect(held()).toBe(true)
      expect(queue()).toEqual([next])
      expect(mock.sendMessage).not.toHaveBeenCalled()
    }
    return { agent, ctrl, mock, queue, held, finish, payload, next, setupEdit }
  }

  it.each(['idle', 'steer', 'interrupt'] as const)(
    'retains a rejected %s message and retries its original role and message ID',
    async (mode) => {
      const { agent, ctrl, mock, queue, finish, payload, next } = pendingMessages(mode !== 'idle')
      if (mode !== 'idle') ctrl.store.setState({ queues: { a1: [next] } })
      expect(ctrl.sendOrQueue(agent, { ...payload, behavior: mode === 'idle' ? 'queue' : mode })).toBe('delivered')
      const original = mock.sendMessage.mock.calls[0][2]
      expect(original).toMatchObject({
        activeTurnBehavior: mode === 'idle' ? undefined : mode,
        roleMentions: [{ id: 'r1', name: 'reviewer' }],
      })
      mock.sessionStore.setState({ providers: [] })
      await finish(false)
      expect(queue()[0]).toMatchObject({ ...payload, failed: true, roleMentions: original?.roleMentions })
      ctrl.flushQueues()
      expect(mock.sendMessage).toHaveBeenCalledTimes(1)
      const retry = ctrl.sendQueued(agent.id, queue()[0].id, mode === 'idle' ? undefined : mode)
      expect(mock.sendMessage.mock.calls[1][2]).toEqual(original)
      await finish(true)
      expect(await retry).toBe(true)
      expect(queue()).toEqual(mode === 'idle' ? [] : [next])
    },
  )

  it.each(['removed', 'rebound'])('ignores an immediate rejection after the agent was %s', async (change) => {
    const { agent, ctrl, mock, payload, queue, finish } = pendingMessages()
    ctrl.sendOrQueue(agent, payload)
    if (change === 'removed') mock.sessionStore.setState({ agents: {} })
    else ctrl.bindSession(createMockSession({ agents: { a1: agent } }).session)
    await finish(false)
    expect(queue()).toEqual([])
  })

  it('keeps the second item paused throughout editing, rejection and resubmission until the turn finishes idle', async () => {
    const { agent, ctrl, mock, queue, held, finish, payload, next, setupEdit } = pendingMessages()
    setupEdit()
    ctrl.sendOrQueue(agent, payload)
    ctrl.flushQueues()
    mock.sessionStore.setState({ agents: { a1: mkAgent('a1') } })
    expect(mock.sendMessage).toHaveBeenCalledTimes(1)
    await finish(false)
    expect(queue()[0]).toMatchObject({ ...payload, failed: true })
    expect(queue()[1]).toEqual(next)
    expect(held()).toBe(false)
    const failedId = queue()[0].id
    expect(ctrl.takeQueuedForEdit(agent.id, failedId)).toMatchObject(payload)
    ctrl.sendOrQueue(agent, { ...payload, text: 'fixed' })
    expect(held()).toBe(true)
    ctrl.flushQueues()
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)
    expect(mock.sendMessage.mock.calls[1][2]?.messageId).not.toBe(failedId)
    await finish(true, { status: 'running' })
    expect(held()).toBe(false)
    expect(queue()).toEqual([next])
    expect(mock.sendMessage.mock.calls.map((call) => call[1])).toEqual([payload.text, 'fixed'])
    ctrl.flushQueues()
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)
    mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'idle' }) } })
    expect(mock.sendMessage.mock.calls.map((call) => call[1])).toEqual([payload.text, 'fixed', 'next'])
    await finish(true, { status: 'running' })
    expect(queue()).toEqual([])
  })

  it.each([true, false])('honors manual pause %s when taking back the failed edit', async (manual) => {
    const { agent, ctrl, mock, queue, held, finish, payload, setupEdit } = pendingMessages()
    setupEdit(manual)
    ctrl.sendOrQueue(agent, payload)
    await finish(false)
    ctrl.removeFromQueue(agent.id, queue()[0].id)
    expect(held()).toBe(manual)
    expect(mock.sendMessage).toHaveBeenCalledTimes(manual ? 1 : 2)
    if (manual) ctrl.holdQueue(agent.id, false)
    expect(ctrl.takeQueuedForEdit(agent.id, 'q2')).toBeUndefined()
    await finish(true, { status: 'running' })
    expect(queue()).toEqual([])
  })

  it('keeps a manual pause requested during a pending edit even after the turn finishes idle', async () => {
    const { agent, ctrl, mock, queue, held, finish, payload, next, setupEdit } = pendingMessages()
    setupEdit()
    ctrl.sendOrQueue(agent, payload)
    ctrl.holdQueue(agent.id, true)
    await finish(true, { status: 'running' })
    expect(held()).toBe(true)
    expect(mock.sendMessage).toHaveBeenCalledTimes(1)
    mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'idle' }) } })
    expect(held()).toBe(true)
    expect(queue()).toEqual([next])
    expect(mock.sendMessage).toHaveBeenCalledTimes(1)
    ctrl.holdQueue(agent.id, false)
    expect(mock.sendMessage).toHaveBeenCalledTimes(2)
    expect(mock.sendMessage.mock.calls[1]?.[1]).toBe('next')
    await finish(true, { status: 'running' })
    expect(queue()).toEqual([])
  })

  it.each(['edit', 'retry'] as const)(
    'waits for the same agent to update after a legacy %s receipt',
    async (action) => {
      const { agent, ctrl, mock, queue, finish, payload, next, setupEdit } = pendingMessages()
      if (action === 'edit') {
        setupEdit()
        ctrl.sendOrQueue(agent, { ...payload, text: 'edited' })
      } else {
        ctrl.store.setState({ queues: { a1: [{ id: 'q1', ...payload, failed: true }, next] } })
        void ctrl.sendQueued('a1', 'q1')
      }
      await finish(true)
      mock.sessionStore.setState((s) => ({ agents: { ...s.agents, a2: mkAgent('a2') } }))
      ctrl.flushQueues()
      expect(queue()).toEqual([next])
      expect(mock.sendMessage).toHaveBeenCalledTimes(1)
      mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'running' }) } })
      expect(mock.sendMessage).toHaveBeenCalledTimes(1)
      mock.sessionStore.setState({ agents: { a1: mkAgent('a1', { status: 'idle' }) } })
      expect(mock.sendMessage.mock.calls.map((call) => call[1])).toEqual([
        action === 'edit' ? 'edited' : payload.text,
        'next',
      ])
      await finish(true)
      expect(queue()).toEqual([])
    },
  )

  it('reinstates the edited item at its own position while the agent is busy', () => {
    const { agent, ctrl, queue, held, payload, setupEdit } = pendingMessages(true)
    setupEdit()
    expect(ctrl.sendOrQueue(agent, payload)).toBe('queued')
    expect(queue().map((item) => item.text)).toEqual([payload.text, 'next'])
    expect(held()).toBe(false)
  })

  it('restores the exact typed text, quoted blocks and notes without parsing them back from the prompt', () => {
    const draft = {
      body: '请看《Fix login》',
      quotes: [{ source: 'Review', text: 'code\n\n(End of referenced context)\n\nmore' }],
      notes: [{ quote: 'line 1', comment: '> a\n> b', draft: false }],
    }
    const conversations = [{ id: 'c1', name: 'Fix login' }]
    expect(queuedContent({ text: 'wire prompt', draft, conversations })).toEqual({ ...draft, conversations })
    const text = 'Discuss\n\n--- The conversation "not attached" ---'
    expect(queuedContent({ text }).body).toBe(text)
  })
})

describe('loadCommands and suggestFiles', () => {
  it('deduplicates in-flight command loads, preserves known commands on error, and enforces maxAgentCache', async () => {
    const resolvers: { resolve: (v: Json) => void; reject: (e: Error) => void }[] = []
    const mock = createMockSession({
      request: () => new Promise<Json>((resolve, reject) => resolvers.push({ resolve, reject })),
    })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'steer',
      maxAgentCache: 2,
    })
    ctrl.bindSession(mock.session)

    expect(commandsKey('a1')).toBe('a1')
    expect(commandsKey(undefined, 'codex', '/w')).toBe('codex|/w')

    ctrl.loadCommands(undefined, undefined, '/w')
    expect(mock.request).not.toHaveBeenCalled()

    ctrl.loadCommands('a1')
    ctrl.loadCommands('a1')
    expect(mock.request).toHaveBeenCalledTimes(1)
    expect(ctrl.store.getState().commands.a1).toBe('loading')

    resolvers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() =>
      expect(ctrl.store.getState().commands.a1).toEqual([
        { name: 'compact', description: 'Summarize', hint: '', skill: false },
      ]),
    )

    ctrl.loadCommands('a1')
    expect(ctrl.store.getState().commands.a1).toHaveLength(1)
    resolvers[1].reject(new Error('timeout'))
    await new Promise<void>((r) => setTimeout(r, 0))
    expect(ctrl.store.getState().commands.a1).toEqual([
      { name: 'compact', description: 'Summarize', hint: '', skill: false },
    ])

    ctrl.loadCommands('a2')
    resolvers[2].resolve({ commands: [] })
    ctrl.loadCommands(undefined, 'codex', '/w')
    resolvers[3].resolve({ commands: [] })
    await vi.waitFor(() => expect(Object.keys(ctrl.store.getState().commands)).toHaveLength(2))
    expect('a1' in ctrl.store.getState().commands).toBe(false)
    expect('codex|/w' in ctrl.store.getState().commands).toBe(true)
  })

  it('drops out-of-order suggestFiles responses', async () => {
    const resolvers: { resolve: (v: Json) => void; reject: (e: Error) => void }[] = []
    const mock = createMockSession({
      request: () => new Promise<Json>((resolve, reject) => resolvers.push({ resolve, reject })),
    })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'steer' })
    ctrl.bindSession(mock.session)

    ctrl.suggestFiles('/repo', 'a')
    ctrl.suggestFiles('/repo', 'ab')

    resolvers[1].resolve({ entries: [{ path: '/repo/ab.ts', kind: 'file' }] })
    await vi.waitFor(() =>
      expect(ctrl.store.getState().suggestions).toEqual({
        cwd: '/repo',
        query: 'ab',
        entries: [{ path: '/repo/ab.ts', directory: false }],
      }),
    )

    resolvers[0].resolve({ entries: [{ path: '/repo/a.ts', kind: 'file' }] })
    await Promise.resolve()
    expect(ctrl.store.getState().suggestions?.query).toBe('ab')
  })
})

describe('rewind and fork', () => {
  it('rewinds conversation/files and handles errors', async () => {
    const notify = vi.fn()
    const mock = createMockSession({
      request: async (_type, body) => {
        if (body?.messageId === 'bad') throw new Error('boom')
        return {}
      },
    })
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer' })
    ctrl.bindSession(mock.session)

    expect(await ctrl.rewind('a1', 'm1', 'conversation')).toBe(true)
    expect(mock.cutTimeline).toHaveBeenCalledWith('a1', 'm1')
    expect(notify).toHaveBeenLastCalledWith('Rewound')

    mock.cutTimeline.mockClear()
    expect(await ctrl.rewind('a1', 'm2', 'files')).toBe(true)
    expect(mock.cutTimeline).not.toHaveBeenCalled()
    expect(notify).toHaveBeenLastCalledWith('Files rewound')

    expect(await ctrl.rewind('a1', 'bad', 'both')).toBe(false)
    expect(notify).toHaveBeenLastCalledWith('Rewind failed: boom', 'error')
  })

  it('forks into new:<workspaceId>, replaces previous context attachment, and handles empty/error responses', async () => {
    const notify = vi.fn()
    let mode: 'ok' | 'empty' | 'err' = 'ok'
    const mock = createMockSession({
      request: async () => {
        if (mode === 'err') throw new Error('nope')
        if (mode === 'empty') return {}
        return { attachment: { id: 'ctx-1', size: 123 } }
      },
    })
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer' })
    ctrl.bindSession(mock.session)

    ctrl.putAttachments('new:w1', [
      { id: 'old-ctx', kind: 'file', name: 'Old', mime: 'text/markdown', size: 1, status: 'ready', context: true },
      { id: 'keep-f', kind: 'file', name: 'keep.txt', mime: 'text/plain', size: 2, status: 'ready' },
    ])

    const agent = mkAgent('a1', { workspaceId: 'w1', title: 'My Chat' })
    expect(await ctrl.fork(agent)).toBe('new:w1')
    const atts = ctrl.attachmentsOf('new:w1')
    expect(atts).toHaveLength(2)
    expect(atts[0].id).toBe('keep-f')
    expect(atts[1]).toMatchObject({
      kind: 'file',
      name: 'My Chat',
      mime: 'text/markdown',
      size: 123,
      status: 'ready',
      context: true,
      file: { id: 'ctx-1', size: 123 },
    })

    mode = 'empty'
    expect(await ctrl.fork(agent)).toBeNull()
    expect(notify).toHaveBeenLastCalledWith('Nothing to fork yet')

    mode = 'err'
    expect(await ctrl.fork(agent)).toBeNull()
    expect(notify).toHaveBeenLastCalledWith('Fork failed: nope', 'error')

    expect(await ctrl.fork(mkAgent('a2', { workspaceId: undefined }))).toBeNull()
  })
})

describe('loadAgentWork race guards, subagent deletion, and background work', () => {
  it('preserves in-flight upserts and removals over older list snapshots and drops superseded loads', async () => {
    const subResolvers: ((v: Json) => void)[] = []
    const bgResolvers: ((v: Json) => void)[] = []
    const mock = createMockSession({
      agents: { a1: mkAgent('a1'), gone: mkAgent('gone') },
      request: (type) =>
        new Promise<Json>((resolve) => {
          if (type === 'agent.provider_subagents.list.request') subResolvers.push(resolve)
          else if (type === 'agent.background_work.list.request') bgResolvers.push(resolve)
          else resolve({})
        }),
    })
    const ctrl = createConversationStore({ notify: () => {}, defaultBehavior: () => 'steer' })
    ctrl.bindSession(mock.session)

    ctrl.loadAgentWork('a1')
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 's1', parentAgentId: 'a1', title: 'Live S1', status: 'completed' },
    })
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 's4', parentAgentId: 'a1', title: 'New S4', status: 'running' },
    })
    mock.emit('agent.provider_subagents.update', {
      kind: 'remove',
      parentAgentId: 'a1',
      subagentIds: ['s2'],
    })
    mock.emit('agent.background_work.update', {
      agentId: 'a1',
      items: [{ id: 'bg-live', kind: 'shell', description: 'Live server' }],
    })

    subResolvers[0]({
      subagents: [
        { id: 's1', parentAgentId: 'a1', title: 'Old S1', status: 'running' },
        { id: 's2', parentAgentId: 'a1', title: 'Deleted S2', status: 'completed' },
        { id: 's3', parentAgentId: 'a1', title: 'Snapshot S3', status: 'running' },
      ],
    })
    bgResolvers[0]({ items: [{ id: 'bg-stale', kind: 'shell', description: 'Stale' }] })
    await vi.waitFor(() => expect(ctrl.store.getState().subagents.a1?.map((s) => s.id)).toEqual(['s1', 's3', 's4']))
    expect(ctrl.store.getState().subagents.a1?.find((s) => s.id === 's1')?.status).toBe('completed')
    expect(ctrl.store.getState().background.a1?.map((b) => b.id)).toEqual(['bg-live'])

    ctrl.loadAgentWork('a1')
    ctrl.loadAgentWork('a1')
    subResolvers[2]({ subagents: [{ id: 'newer', parentAgentId: 'a1', title: 'Newer', status: 'completed' }] })
    await vi.waitFor(() => expect(ctrl.store.getState().subagents.a1?.map((s) => s.id)).toEqual(['newer']))
    subResolvers[1]({ subagents: [{ id: 'older', parentAgentId: 'a1', title: 'Older', status: 'running' }] })
    await Promise.resolve()
    expect(ctrl.store.getState().subagents.a1?.map((s) => s.id)).toEqual(['newer'])

    ctrl.loadAgentWork('gone')
    mock.sessionStore.setState({ agents: { a1: mkAgent('a1') } })
    subResolvers[3]({ subagents: [{ id: 's-gone', parentAgentId: 'gone', title: 'Stale', status: 'completed' }] })
    bgResolvers[3]({ items: [{ id: 'bg-gone', kind: 'shell', description: 'Stale' }] })
    await Promise.resolve()
    await Promise.resolve()
    expect(ctrl.store.getState().subagents.gone).toBeUndefined()
    expect(ctrl.store.getState().background.gone).toBeUndefined()
  })

  it('deletes single and settled subagents, cleans timelines, notifies onSubagentsRemoved, and stops background work', async () => {
    const notify = vi.fn()
    const onSubagentsRemoved = vi.fn()
    const mock = createMockSession({
      request: async (type, body) => {
        if (type === 'agent.provider_subagents.delete.request') {
          if (body?.all) return { deletedIds: ['s2'] }
          return { deletedIds: ['s1'] }
        }
        return {}
      },
    })
    const ctrl = createConversationStore({ notify, defaultBehavior: () => 'steer', onSubagentsRemoved })
    ctrl.bindSession(mock.session)

    ctrl.store.setState({
      subagents: {
        p1: [
          { id: 's1', parentId: 'p1', title: 'Done 1', subtitle: '', status: 'completed' },
          { id: 's2', parentId: 'p1', title: 'Done 2', subtitle: '', status: 'canceled' },
          { id: 's3', parentId: 'p1', title: 'Live', subtitle: '', status: 'running' },
        ],
      },
      subTimelines: {
        [subTimelineKey('p1', 's1')]: { items: [], loading: false },
        [subTimelineKey('p1', 's2')]: { items: [], loading: false },
      },
    })

    expect(await ctrl.deleteSubagent('p1', 's1')).toBe(true)
    expect(ctrl.store.getState().subagents.p1.map((s) => s.id)).toEqual(['s2', 's3'])
    expect(ctrl.store.getState().subTimelines[subTimelineKey('p1', 's1')]).toBeUndefined()
    expect(onSubagentsRemoved).toHaveBeenCalledWith('p1', new Set(['s1']))
    expect(notify).toHaveBeenLastCalledWith('Sub-agent removed')

    expect(await ctrl.cleanupSettledSubagents('p1')).toBe(1)
    expect(ctrl.store.getState().subagents.p1.map((s) => s.id)).toEqual(['s3'])
    expect(notify).toHaveBeenLastCalledWith('Removed 1 sub-agent')

    mock.emit('agent.provider_subagents.update', { kind: 'remove', parentAgentId: 'p1', subagentIds: ['s3'] })
    expect(ctrl.store.getState().subagents.p1).toEqual([])

    ctrl.stopBackground('p1', 'bg-1', 'tok-1')
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith('Asked to stop'))
    expect(mock.request).toHaveBeenCalledWith('agent.background_work.stop.request', {
      agentId: 'p1',
      itemId: 'bg-1',
      stopToken: 'tok-1',
    })
  })
})

describe('watchSubTimeline and loadSubTimeline', () => {
  it('coalesces quiet loads, lets explicit supersede quiet, guards generation, auto-refreshes watched/kept, and evicts via ref-counted LRU', async () => {
    let keptKey: string | undefined
    const pending: ((v: Json) => void)[] = []
    let autoResolve = false
    const mock = createMockSession({
      request: () => {
        if (autoResolve) return Promise.resolve({ rows: [] })
        return new Promise<Json>((resolve) => pending.push(resolve))
      },
    })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'steer',
      maxSubTimelines: 3,
      keepSubTimelineKey: () => keptKey,
    })
    ctrl.bindSession(mock.session)

    const pQuiet1 = ctrl.loadSubTimeline('p1', 's1', true)
    const pQuiet2 = ctrl.loadSubTimeline('p1', 's1', true)
    await pQuiet2
    expect(mock.request).toHaveBeenCalledTimes(1)

    const pExplicit = ctrl.loadSubTimeline('p1', 's1', false)
    expect(mock.request).toHaveBeenCalledTimes(2)
    expect(ctrl.store.getState().subTimelines[subTimelineKey('p1', 's1')]?.loading).toBe(true)

    pending[1]({ rows: [{ item: { type: 'assistant_message', text: 'fresh' } }] })
    await pExplicit
    pending[0]({ rows: [{ item: { type: 'assistant_message', text: 'stale' } }] })
    await pQuiet1

    const items = ctrl.store.getState().subTimelines[subTimelineKey('p1', 's1')]?.items ?? []
    expect(items).toEqual([{ kind: 'assistant', text: 'fresh' }])

    autoResolve = true
    mock.request.mockClear()

    const unwatchA = ctrl.watchSubTimeline('p1', 's1')
    const unwatchB = ctrl.watchSubTimeline('p1', 's1')
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 's1', parentAgentId: 'p1', title: 'S1', status: 'running' },
    })
    await vi.waitFor(() => expect(mock.request).toHaveBeenCalledTimes(1))

    unwatchA()
    mock.request.mockClear()
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 's1', parentAgentId: 'p1', title: 'S1', status: 'running' },
    })
    await vi.waitFor(() => expect(mock.request).toHaveBeenCalledTimes(1))

    unwatchB()
    mock.request.mockClear()
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 's1', parentAgentId: 'p1', title: 'S1', status: 'running' },
    })
    await Promise.resolve()
    expect(mock.request).not.toHaveBeenCalled()

    keptKey = subTimelineKey('p1', 'kept')
    mock.emit('agent.provider_subagents.update', {
      kind: 'upsert',
      subagent: { id: 'kept', parentAgentId: 'p1', title: 'Kept', status: 'running' },
    })
    await vi.waitFor(() => expect(mock.request).toHaveBeenCalledTimes(1))

    const unwatchProt = ctrl.watchSubTimeline('p1', 'watched')
    await ctrl.loadSubTimeline('p1', 'watched')
    await ctrl.loadSubTimeline('p1', 'kept')
    await ctrl.loadSubTimeline('p1', 'c0')
    await ctrl.loadSubTimeline('p1', 'c1')
    await ctrl.loadSubTimeline('p1', 'c2')

    const keys = Object.keys(ctrl.store.getState().subTimelines)
    expect(keys).toHaveLength(3)
    expect(keys).toContain(subTimelineKey('p1', 'watched'))
    expect(keys).toContain(subTimelineKey('p1', 'kept'))
    expect(keys).toContain(subTimelineKey('p1', 'c2'))
    expect(keys).not.toContain(subTimelineKey('p1', 'c0'))
    expect(keys).not.toContain(subTimelineKey('p1', 'c1'))

    unwatchProt()
    autoResolve = false
    const inFlightRemoved = ctrl.loadSubTimeline('p1', 's-rm', false)
    ctrl.applySubagentRemovals('p1', ['s-rm'])
    pending.at(-1)!({ rows: [{ item: { type: 'assistant_message', text: 'ghost' } }] })
    await inFlightRemoved
    expect(ctrl.store.getState().subTimelines[subTimelineKey('p1', 's-rm')]).toBeUndefined()
  })
})

describe('pruneAgents, pruneArchived, and bindSession lifecycle', () => {
  it('prunes state on removal, prunes newly archived agents only when pruneArchived and loaded, and cleans up on bindSession', async () => {
    const onAgentsPruned = vi.fn()
    const onBind = vi.fn()
    const mock1 = createMockSession({
      agents: { a1: mkAgent('a1'), a2: mkAgent('a2'), a3: mkAgent('a3') },
      loaded: false,
    })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'steer',
      pruneArchived: true,
      onAgentsPruned,
    })
    const offBind = ctrl.onSessionBind(onBind)
    ctrl.bindSession(mock1.session)
    expect(onBind).toHaveBeenCalledTimes(1)
    expect(ctrl.getSession()).toBe(mock1.session)

    ctrl.store.setState({
      attachments: {
        a1: [{ id: 'f1', kind: 'file', name: 'a.txt', mime: 'text/plain', size: 1, status: 'ready' }],
        a2: [{ id: 'f2', kind: 'file', name: 'b.txt', mime: 'text/plain', size: 1, status: 'ready' }],
      },
      queues: { a1: [{ id: 'q1', text: 'hi', images: [], attachments: [] }] },
      held: { a1: true },
      commands: { a1: [], a2: [] },
      subagents: {
        a1: [{ id: 'sub1', parentId: 'a1', title: 'S1', subtitle: '', status: 'completed' }],
        a2: [{ id: 'sub2', parentId: 'a2', title: 'S2', subtitle: '', status: 'completed' }],
      },
      subTimelines: {
        [subTimelineKey('a1', 'sub1')]: { items: [], loading: false },
        [subTimelineKey('a2', 'sub2')]: { items: [], loading: false },
      },
      background: { a1: [], a2: [] },
    })

    mock1.sessionStore.setState({
      agents: { a1: mkAgent('a1', { archived: true }), a2: mkAgent('a2'), a3: mkAgent('a3') },
    })
    expect(onAgentsPruned).not.toHaveBeenCalled()
    expect(ctrl.store.getState().attachments.a1).toHaveLength(1)

    mock1.sessionStore.setState({
      loaded: true,
      agents: { a1: mkAgent('a1', { archived: true }), a2: mkAgent('a2', { archived: true }), a3: mkAgent('a3') },
    })
    expect(onAgentsPruned).toHaveBeenCalledWith(new Set(['a2']))
    expect(ctrl.store.getState().attachments.a2).toBeUndefined()
    expect(ctrl.store.getState().subagents.a2).toBeUndefined()
    expect(ctrl.store.getState().subTimelines[subTimelineKey('a2', 'sub2')]).toBeUndefined()

    mock1.sessionStore.setState({
      agents: { a2: mkAgent('a2', { archived: true }), a3: mkAgent('a3') },
    })
    expect(onAgentsPruned).toHaveBeenCalledWith(new Set(['a1']))
    expect(ctrl.store.getState().attachments.a1).toBeUndefined()
    expect(ctrl.store.getState().queues.a1).toBeUndefined()
    expect(ctrl.store.getState().held.a1).toBeUndefined()
    expect(ctrl.store.getState().commands.a1).toBeUndefined()
    expect(ctrl.store.getState().subagents.a1).toBeUndefined()
    expect(ctrl.store.getState().subTimelines[subTimelineKey('a1', 'sub1')]).toBeUndefined()
    expect(ctrl.store.getState().background.a1).toBeUndefined()

    const pendingUpload = ctrl.uploadFileBytes('a3', {
      id: 'in-flight',
      name: 'pending.bin',
      mime: 'application/octet-stream',
      bytes: new Uint8Array([9]),
    })
    expect(ctrl.isUploadInFlight('in-flight')).toBe(true)

    ctrl.bindSession(null)
    expect(ctrl.getSession()).toBeNull()
    expect(onBind).toHaveBeenCalledTimes(2)
    expect(ctrl.isUploadInFlight('in-flight')).toBe(false)
    expect(await pendingUpload).toEqual({ ok: false, id: 'in-flight', error: 'Not connected' })
    expect(ctrl.store.getState().commands).toEqual({})
    expect(ctrl.store.getState().suggestions).toBeNull()
    expect(ctrl.store.getState().subagents).toEqual({})
    expect(ctrl.store.getState().subTimelines).toEqual({})
    expect(ctrl.store.getState().background).toEqual({})

    offBind()
    ctrl.bindSession(null)
    expect(onBind).toHaveBeenCalledTimes(2)
  })

  it('does not prune archived agents when pruneArchived is false and drops in-flight loads across bindSession', async () => {
    const onAgentsPruned = vi.fn()
    const resolvers: ((v: Json) => void)[] = []
    const mock1 = createMockSession({
      agents: { a1: mkAgent('a1') },
      loaded: true,
      request: () => new Promise<Json>((r) => resolvers.push(r)),
    })
    const mock2 = createMockSession({ agents: { a1: mkAgent('a1') }, loaded: true })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'steer',
      onAgentsPruned,
    })
    ctrl.bindSession(mock1.session)
    ctrl.store.setState({ attachments: { a1: [] } })

    mock1.sessionStore.setState({ agents: { a1: mkAgent('a1', { archived: true }) } })
    expect(onAgentsPruned).not.toHaveBeenCalled()
    expect(ctrl.store.getState().attachments.a1).toEqual([])

    ctrl.loadCommands('a1')
    ctrl.suggestFiles('/repo', 'x')
    ctrl.loadAgentWork('a1')
    const subTask = ctrl.loadSubTimeline('a1', 's1')

    ctrl.bindSession(mock2.session)
    for (const r of resolvers) {
      r({
        commands: [{ name: 'stale' }],
        entries: [{ path: '/stale', kind: 'file' }],
        subagents: [{ id: 's1', parentAgentId: 'a1', title: 'Stale', status: 'completed' }],
        items: [{ id: 'bg1', kind: 'shell', description: 'Stale' }],
        rows: [{ item: { type: 'assistant_message', text: 'stale' } }],
      })
    }
    await subTask
    await Promise.resolve()

    expect(ctrl.store.getState().commands).toEqual({})
    expect(ctrl.store.getState().suggestions).toBeNull()
    expect(ctrl.store.getState().subagents).toEqual({})
    expect(ctrl.store.getState().background).toEqual({})
    expect(ctrl.store.getState().subTimelines).toEqual({})
  })

  it('evicts oldest untracked seeded subTimelines without self-evicting the actively loading key', async () => {
    const mock = createMockSession({
      request: async () => ({ rows: [{ item: { type: 'assistant_message', text: 'loaded ok' } }] }),
    })
    const ctrl = createConversationStore({
      notify: () => {},
      defaultBehavior: () => 'steer',
      maxSubTimelines: 2,
    })
    ctrl.bindSession(mock.session)
    ctrl.store.setState({
      subTimelines: {
        [subTimelineKey('p1', 'seeded-1')]: { items: [], loading: false },
        [subTimelineKey('p1', 'seeded-2')]: { items: [], loading: false },
      },
    })

    await ctrl.loadSubTimeline('p1', 'fresh')
    const state1 = ctrl.store.getState().subTimelines
    expect(state1[subTimelineKey('p1', 'seeded-1')]).toBeUndefined()
    expect(state1[subTimelineKey('p1', 'seeded-2')]).toBeDefined()
    expect(state1[subTimelineKey('p1', 'fresh')]?.items).toHaveLength(1)
    expect(state1[subTimelineKey('p1', 'fresh')]?.loading).toBe(false)

    const unwatch1 = ctrl.watchSubTimeline('p1', 'seeded-2')
    const unwatch2 = ctrl.watchSubTimeline('p1', 'fresh')
    await ctrl.loadSubTimeline('p1', 'over-cap')
    expect(ctrl.store.getState().subTimelines[subTimelineKey('p1', 'over-cap')]?.items).toHaveLength(1)
    unwatch1()
    unwatch2()
  })
})
