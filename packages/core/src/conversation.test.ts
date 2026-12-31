import { describe, expect, it } from 'vitest'
import { setZh } from './i18n'
import { providerOf } from './model'
import {
  isImageName,
  sentSegments,
  sentParts,
  applyPick,
  backgroundOf,
  backgroundWork,
  commandOf,
  commandsOf,
  cycle,
  enqueue,
  FILE_BEGIN,
  FILE_CHUNK,
  FILE_END,
  fileFrames,
  filterCommands,
  matchOffsets,
  messagePictures,
  onlyPictureNames,
  readableName,
  type Queued,
  queueStatus,
  relativeTo,
  removeQueued,
  rewindModes,
  sortSubagents,
  subagentOf,
  suggestionsOf,
  takeNext,
  textToSend,
  triggerAt,
  upsertSubagent,
  wholeTool,
  withoutMark,
} from './conversation'

describe('triggers', () => {
  it('reads a slash command only at the start, before any space', () => {
    expect(triggerAt('/com', 4)).toEqual({ kind: 'slash', query: 'com', from: 0, to: 4 })
    expect(triggerAt('/', 1)).toEqual({ kind: 'slash', query: '', from: 0, to: 1 })
    expect(triggerAt('/compact now', 12)).toBeNull()
    expect(triggerAt('say /com', 8)).toBeNull()
  })

  it('reads the @ query the caret ends', () => {
    expect(triggerAt('look at @src/ma', 15)).toEqual({ kind: 'mention', query: 'src/ma', from: 8, to: 15 })
    expect(triggerAt('@', 1)).toEqual({ kind: 'mention', query: '', from: 0, to: 1 })
    expect(triggerAt('see @REA and more', 8)).toEqual({ kind: 'mention', query: 'REA', from: 4, to: 8 })
    expect(triggerAt('mail me@example.com', 19)).toBeNull()
    expect(triggerAt('@done ', 6)).toBeNull()
  })

  it('puts what was chosen in place of the query, a space after it', () => {
    const slash = triggerAt('/com', 4)!
    expect(applyPick('/com', slash, 'compact')).toEqual({ text: '/compact ', caret: 9 })
    const mention = triggerAt('read @REA please', 9)!
    expect(applyPick('read @REA please', mention, 'README.md')).toEqual({ text: 'read @README.md please', caret: 16 })
    const folder = triggerAt('@sr', 3)!
    expect(applyPick('@sr', folder, 'src/')).toEqual({ text: '@src/ ', caret: 6 })
  })
})

describe('commands', () => {
  const list = commandsOf({
    commands: [
      { name: 'compact', description: 'Compact the context' },
      { name: '/context', description: 'Show context', argumentHint: '[detail]' },
      { name: 'vim' },
      { name: 'frontend-design:frontend-design', kind: 'skill' },
      { description: 'no name' },
    ],
  })

  it('reads them leniently', () => {
    expect(list.map((c) => c.name)).toEqual(['compact', 'context', 'vim', 'frontend-design:frontend-design'])
    expect(list[1].hint).toBe('[detail]')
    expect(list[3].skill).toBe(true)
  })

  it('filters by prefix first, then by what they contain, and hides those with no place here', () => {
    expect(filterCommands(list, 'co').map((c) => c.name)).toEqual(['compact', 'context'])
    expect(filterCommands(list, 'design').map((c) => c.name)).toEqual(['frontend-design:frontend-design'])
    expect(filterCommands(list, '').map((c) => c.name)).not.toContain('vim')
  })

  it('knows a message that is a command alone', () => {
    expect(commandOf(' /Clear ')).toBe('clear')
    expect(commandOf('/clear the cache')).toBeNull()
    expect(commandOf('clear')).toBeNull()
  })
})

describe('suggestions', () => {
  it('reads entries, else an older service’s directories', () => {
    expect(
      suggestionsOf({
        entries: [
          { path: '/p/a', kind: 'directory' },
          { path: '/p/b.ts', kind: 'file' },
        ],
      }),
    ).toEqual([
      { path: '/p/a', directory: true },
      { path: '/p/b.ts', directory: false },
    ])
    expect(suggestionsOf({ entries: [], directories: ['/p/x'] })).toEqual([{ path: '/p/x', directory: true }])
  })

  it('makes paths relative to the project', () => {
    expect(relativeTo('/Users/me/p/src/a.ts', '/Users/me/p')).toBe('src/a.ts')
    expect(relativeTo('/Users/me/p/src/a.ts', '/Users/me/p/')).toBe('src/a.ts')
    expect(relativeTo('/Users/me/pp/a.ts', '/Users/me/p')).toBe('/Users/me/pp/a.ts')
  })
})

describe('the queue', () => {
  const q = (id: string): Queued => ({ id, text: id, images: [], attachments: [] })

  it('sends in order, one at a time', () => {
    let list = enqueue(undefined, q('a'))
    list = enqueue(list, q('b'))
    list = enqueue(list, q('c'))
    const [next, rest] = takeNext(list)
    expect(next?.id).toBe('a')
    expect(rest.map((x) => x.id)).toEqual(['b', 'c'])
    expect(takeNext([])).toEqual([undefined, []])
  })

  it('removes a queued item', () => {
    const list = [q('a'), q('b'), q('c')]
    expect(removeQueued(list, 'b').map((x) => x.id)).toEqual(['a', 'c'])
  })

  it('names pictures sent alone, for the service wants some text', () => {
    const img = { name: 'image.png', mime: 'image/png', data: 'AA' }
    expect(textToSend('  hi  ', [img])).toBe('hi')
    expect(textToSend('', [img, { ...img, name: 'b.png' }])).toBe('[image.png] [b.png]')
    expect(textToSend('', [])).toBe('')
    expect(onlyPictureNames('[image.png] [b.png]', ['image.png', 'b.png'])).toBe(true)
    expect(onlyPictureNames('look [image.png]', ['image.png'])).toBe(false)
  })
})

describe('uploads', () => {
  it('frames a file as begin, chunks and end under the request id', () => {
    const bytes = new Uint8Array(300 * 1024).map((_, i) => i % 251)
    const frames = fileFrames('req-1', 'a.bin', 'application/octet-stream', '1970-01-01T00:00:00.000Z', bytes)
    expect(frames.map((f) => f[0])).toEqual([FILE_BEGIN, FILE_CHUNK, FILE_CHUNK, FILE_CHUNK, FILE_END])
    for (const f of frames) {
      expect(f[1]).toBe(5)
      expect(new TextDecoder().decode(f.subarray(2, 7))).toBe('req-1')
    }
    const begin = frames[0]
    const metaLen = (begin[7] << 8) | begin[8]
    const meta = JSON.parse(new TextDecoder().decode(begin.subarray(9, 9 + metaLen)))
    expect(meta).toEqual({
      mime: 'application/octet-stream',
      size: bytes.length,
      encoding: 'binary',
      modifiedAt: '1970-01-01T00:00:00.000Z',
      fileName: 'a.bin',
    })
    const body = frames.slice(1, -1).map((f) => f.subarray(7))
    expect(body.reduce((n, b) => n + b.length, 0)).toBe(bytes.length)
    expect(body[1][0]).toBe(bytes[128 * 1024])
    expect(frames[4].length).toBe(7)
  })
})

describe('attachment names', () => {
  it('names a hash, a UUID or a bare paste by what it is, numbered past those taken', () => {
    setZh(true)
    expect(readableName('919e2e60b981c4d7a3f0e5b6c2d1faa93.png', 'image', [])).toBe('图片 1.png')
    expect(readableName('A5E547FF-0F58-400D-A6A2-0297DFC2FA36.PNG', 'image', [])).toBe('图片 1.png')
    expect(readableName('image.png', 'image', ['图片 1.png', '图片 2.png'])).toBe('图片 3.png')
    expect(readableName('0123456789abcdef0123.pdf', 'file', [])).toBe('文件 1.pdf')
    setZh(false)
    expect(readableName('.jpg', 'image', [])).toBe('Image 1.jpg')
    expect(readableName('', 'file', [])).toBe('File 1')
  })

  it('keeps a name of its own', () => {
    for (const name of [
      'shot.png',
      '林晗 简历.pdf',
      'Screenshot 2026-12-02 at 10.00.00.png',
      'cafe.png',
      'IMG_1234.JPG',
      'README',
    ]) {
      expect(readableName(name, 'image', [name])).toBe(name)
    }
  })
})

describe('sub-agents and background work', () => {
  it('reads a sub-agent with its fallbacks', () => {
    expect(
      subagentOf({ id: 't1', parentAgentId: 'p', description: 'Survey', status: 'running', stopToken: 'k' }),
    ).toEqual({
      id: 't1',
      parentId: 'p',
      title: 'Survey',
      subtitle: 'Survey',
      status: 'running',
      stopToken: 'k',
    })
    expect(subagentOf({})).toBeNull()
  })

  it('updates one in place and shows running ones first', () => {
    const a = subagentOf({ id: 'a', status: 'completed' })!
    const b = subagentOf({ id: 'b', status: 'running' })!
    let list = upsertSubagent([a], b)
    list = upsertSubagent(list, { ...a, status: 'failed' })
    expect(list.map((s) => [s.id, s.status])).toEqual([
      ['a', 'failed'],
      ['b', 'running'],
    ])
    expect(sortSubagents(list).map((s) => s.id)).toEqual(['b', 'a'])
  })

  it('preserves swarm metadata, model and title on subagents', () => {
    const worker = subagentOf({
      id: 'sw1',
      parentAgentId: 'p1',
      title: '@reviewer',
      subtitle: 'swarm · gemini-3-pro',
      status: 'running',
      model: 'gemini-3-pro',
      swarm: true,
      swarmTitle: 'Release verification',
    })
    expect(worker).toMatchObject({
      id: 'sw1',
      title: '@reviewer',
      model: 'gemini-3-pro',
      swarm: true,
      swarmTitle: 'Release verification',
    })
    const inferred = subagentOf({ id: 'sw2', title: '@checker', subtitle: 'swarm · flash', status: 'completed' })
    expect(inferred?.swarm).toBe(true)
    const normal = subagentOf({ id: 's1', title: 'Researcher', subtitle: 'research', status: 'completed' })
    expect(normal?.swarm).toBeUndefined()
    expect(normal?.model).toBeUndefined()
  })

  it('reads background work, stoppable or not', () => {
    expect(
      backgroundOf({
        items: [
          { id: '1', kind: 'shell', description: ' Dev server ', canStop: true, stopToken: '1' },
          { id: '2', canStop: false, stopToken: '2' },
        ],
      }),
    ).toEqual([
      { id: '1', kind: 'shell', label: 'Dev server', command: undefined, stopToken: '1' },
      { id: '2', kind: '', label: '', command: undefined, stopToken: undefined },
    ])
    expect(backgroundOf({ items: [{ id: '3', command: ' npm run dev ' }] })[0].command).toBe('npm run dev')
  })

  it("says the work outside the turn in one line, as T3 Code's end of the conversation", () => {
    setZh(false)
    const sub = (id: string, status: string) =>
      subagentOf({ id, description: `Survey ${id}`, subtitle: 'general-purpose', status, stopToken: id })!
    expect(backgroundWork([], [sub('a', 'completed')])).toBeNull()
    expect(
      backgroundWork([{ id: '1', kind: 'shell', label: 'Dev server', command: 'npm run dev', stopToken: '1' }], [])
        ?.title,
    ).toBe('Running · Dev server')
    expect(backgroundWork([{ id: '1', kind: 'shell', label: '', command: 'npm run dev' }], [])?.title).toBe(
      'Running · npm run dev',
    )
    expect(backgroundWork([{ id: '1', kind: 'shell', label: '' }], [])?.title).toBe('Running a command')
    const sched = backgroundWork([{ id: 's1', kind: 'schedule', label: 'Check CI every 5m' }], [])!
    expect(sched.pieces[0].kind).toBe('schedule')
    expect(sched.title).toBe('Scheduled · Check CI every 5m')
    expect(backgroundWork([{ id: 's2', kind: 'schedule', label: '' }], [])?.title).toBe('Scheduled task')
    expect(
      backgroundWork(
        [
          { id: '1', kind: 'shell', label: 'Dev server', command: 'npm run dev' },
          { id: 's1', kind: 'schedule', label: 'Check CI' },
        ],
        [],
      )?.title,
    ).toBe('Running 1 command and 1 schedule')
    const many = backgroundWork(
      [
        { id: '1', kind: 'shell', label: 'Dev server', command: 'npm run dev', stopToken: '1' },
        { id: '2', kind: 'shell', label: '', command: 'tail -f log' },
      ],
      [sub('a', 'running'), sub('b', 'completed')],
    )!
    expect(many.title).toBe('Running 2 commands and 1 sub-agent')
    expect(many.pieces.map((p) => [p.kind, p.label])).toEqual([
      ['command', 'Dev server'],
      ['command', 'tail -f log'],
      ['subagent', 'Survey a'],
    ])
    expect(many.pieces[2]).toMatchObject({ detail: 'general-purpose', stopToken: 'a' })
    setZh(true)
    expect(backgroundWork([], [sub('a', 'running'), sub('c', 'running')])?.title).toBe('正在运行 2 个子智能体')
    expect(
      backgroundWork(
        [
          { id: '1', kind: 'shell', label: '', command: 'ls' },
          { id: '2', kind: 'shell', label: '' },
        ],
        [sub('a', 'running')],
      )?.title,
    ).toBe('正在运行 2 条命令和 1 个子智能体')
    setZh(false)
  })
})

describe('rewind and find', () => {
  it('offers what each provider can go back in', () => {
    expect(rewindModes('claude')).toEqual(['conversation', 'files', 'both'])
    expect(rewindModes('codex')).toEqual(['conversation'])
    expect(rewindModes('gemini')).toEqual([])
  })

  it('uses declared rewind capabilities and resolves aliased providers by family', () => {
    const providers = [
      providerOf({ provider: 'work-cc', family: 'claude', status: 'ready' })!,
      providerOf({ provider: 'work-cx', family: 'codex', status: 'ready' })!,
      providerOf({
        provider: 'custom-both',
        family: 'custom',
        status: 'ready',
        capabilities: { canRewindConversation: true, canRewindFiles: true },
      })!,
      providerOf({
        provider: 'custom-files',
        family: 'custom',
        status: 'ready',
        capabilities: { canRewindConversation: false, canRewindFiles: true },
      })!,
      providerOf({
        provider: 'custom-conv',
        family: 'custom',
        status: 'ready',
        capabilities: { canRewindConversation: true },
      })!,
      providerOf({
        provider: 'claude-locked',
        family: 'claude',
        status: 'ready',
        capabilities: { canRewindConversation: false, canRewindFiles: false },
      })!,
    ]
    expect(rewindModes('work-cc', providers)).toEqual(['conversation', 'files', 'both'])
    expect(rewindModes('work-cx', providers)).toEqual(['conversation'])
    expect(rewindModes('custom-both', providers)).toEqual(['conversation', 'files', 'both'])
    expect(rewindModes('custom-files', providers)).toEqual(['files'])
    expect(rewindModes('custom-conv', providers)).toEqual(['conversation'])
    expect(rewindModes('claude-locked', providers)).toEqual([])
  })

  it('finds every match in any case and cycles through them', () => {
    expect(matchOffsets('Readme and README', 'readme')).toEqual([0, 11])
    expect(matchOffsets('aaaa', 'aa')).toEqual([0, 2])
    expect(matchOffsets('abc', '')).toEqual([])
    expect(cycle(2, 3, 1)).toBe(0)
    expect(cycle(0, 3, -1)).toBe(2)
    expect(cycle(0, 0, 1)).toBe(0)
  })
})

describe('lists rendered by id hold each id once', () => {
  it('keeps the first place and the last word', async () => {
    const { uniqueBy, enqueue, backgroundOf, suggestionsOf } = await import('./conversation')
    expect(
      uniqueBy(
        [
          { id: 'a', v: 1 },
          { id: 'b', v: 1 },
          { id: 'a', v: 2 },
        ],
        (x) => x.id,
      ),
    ).toEqual([
      { id: 'a', v: 2 },
      { id: 'b', v: 1 },
    ])
    const q = { id: 'e855d507-b662-4fe8-8e5e-a302d3914b96', text: 'hi', images: [], attachments: [] }
    expect(enqueue(enqueue([], q), q)).toHaveLength(1)
    expect(
      backgroundOf({
        items: [
          { id: 'w1', description: 'one' },
          { id: 'w1', description: 'one, again' },
        ],
      }),
    ).toEqual([{ id: 'w1', kind: '', label: 'one, again', stopToken: undefined }])
    expect(
      suggestionsOf({
        entries: [
          { path: '/p/a.md', kind: 'file' },
          { path: '/p/a.md', kind: 'file' },
        ],
      }),
    ).toHaveLength(1)
  })
})

describe('sent messages', () => {
  it('reads each attachment named in brackets as a chip where it stood', () => {
    expect(sentSegments('see [a b.png] and [notes.md], not [this]')).toEqual([
      { text: 'see ' },
      { chip: 'a b.png' },
      { text: ' and ' },
      { chip: 'notes.md' },
      { text: ', not [this]' },
    ])
    expect(sentSegments('[x.png]')).toEqual([{ chip: 'x.png' }])
    expect(sentSegments('[ x.png]')).toEqual([{ text: '[ x.png]' }])
  })
  it('keeps referred titles intact and uses real attachment names for image and file chips', () => {
    const title = '和 [图.png] @reviewer 讨论'
    expect(
      sentParts(
        `请看《${title}》[@reviewer shot][@reviewer notes][plan.png] 请 @reviewer 核对`,
        new Set([title]),
        ['@reviewer shot'],
        ['@reviewer notes', 'plan.png'],
      ),
    ).toEqual([
      { text: '请看' },
      { conversation: title },
      { chip: '@reviewer shot', image: true },
      { chip: '@reviewer notes', image: false },
      { chip: 'plan.png', image: false },
      { text: ' 请 @reviewer 核对' },
    ])
    expect(sentParts('See [legacy.jpg] [link]', new Set())).toEqual([
      { text: 'See ' },
      { chip: 'legacy.jpg', image: true },
      { text: ' [link]' },
    ])
  })

  it('tells a picture by its name', () => {
    expect(isImageName('a.HEIC')).toBe(true)
    expect(isImageName('a.md')).toBe(false)
  })
  it('describes queued status for normal, held, and failed heads in English and Chinese', () => {
    const q1: Queued = { id: 'q1', text: 'first', images: [], attachments: [] }
    const q2: Queued = { id: 'q2', text: 'second', images: [], attachments: [] }
    try {
      setZh(false)
      expect(queueStatus([q1], false)).toBe('Queued · sent when this turn ends')
      expect(queueStatus([q1, q2], false)).toBe('Queued · 2, sent one by one as each turn ends')
      expect(queueStatus([q1, q2], true, true)).toBe('Queued · paused — Esc to edit, send to continue')
      expect(queueStatus([q1, q2], true, false)).toBe('Queued · paused — send to continue')
      expect(queueStatus([{ ...q1, failed: true }, q2], false, true)).toBe(
        'Queued · paused — edit, retry, or remove to continue',
      )
      expect(queueStatus([{ ...q1, failed: true }, q2], true, false)).toBe(
        'Queued · paused — edit, retry, or remove to continue',
      )
      expect(queueStatus([q1, { ...q2, failed: true }], false)).toBe('Queued · 2, sent one by one as each turn ends')
      setZh(true)
      expect(queueStatus([{ ...q1, failed: true }], false)).toBe('排队中 · 发送失败已暂停 — 编辑、重试或移除后继续')
      expect(queueStatus([q1], true, false)).toBe('排队中 · 已暂停 — 发送则继续')
      expect(queueStatus([q1], true, true)).toBe('排队中 · 已暂停 — 按 Esc 取回编辑，发送则继续')
    } finally {
      setZh(false)
    }
  })
})

describe('wholeTool', () => {
  const tool = (detail: Record<string, unknown>) =>
    ({
      kind: 'tool',
      callId: 'c',
      name: 'Bash',
      detailType: 'shell',
      status: 'completed',
      summary: '',
      detail,
    }) as const

  it('asks once for a call that came cut, again after a failure, and not for one that is whole', async () => {
    let asked = 0
    const client = {
      request: async () => {
        if (++asked === 1) throw new Error('offline')
        return {
          item: { type: 'tool_call', callId: 'c', status: 'completed', detail: { type: 'shell', output: 'all' } },
        }
      },
    } as unknown as Parameters<typeof wholeTool>[0]
    const whole = tool({ type: 'shell', output: 'x' })
    expect(await wholeTool(client, 'a', whole)).toBe(whole)
    const cut = tool({ type: 'shell', output: 'x…y', outputCut: 9000 })
    expect(withoutMark(cut).detail).toEqual({ type: 'shell', output: 'x…y' })
    await expect(wholeTool(client, 'a', cut)).rejects.toThrow('offline')
    await Promise.resolve()
    expect((await wholeTool(client, 'a', cut)).detail.output).toBe('all')
    await wholeTool(client, 'a', cut)
    expect(asked).toBe(2)
  })
})

describe('messagePictures', () => {
  it('requests by messageId and optional text, formats data URLs, and skips empty queries', async () => {
    const calls: [string, Record<string, unknown>][] = []
    const client = {
      request: async (type: string, body: Record<string, unknown> = {}) => {
        calls.push([type, body])
        if (body.messageId === 'fail') throw new Error('offline')
        return {
          agentId: body.agentId,
          messageId: body.messageId ?? '',
          pictures: [
            { mimeType: 'image/png', data: 'AAAA' },
            { mimeType: 'image/jpeg' },
            { mimeType: 'image/webp', data: 'BBBB' },
          ],
        }
      },
    } as unknown as Parameters<typeof messagePictures>[0]

    expect(await messagePictures(client, 'a1', undefined)).toEqual([])
    expect(await messagePictures(client, 'a1', '', '')).toEqual([])
    expect(calls).toHaveLength(0)

    expect(await messagePictures(client, 'a1', 'm1', 'hello')).toEqual([
      'data:image/png;base64,AAAA',
      'data:image/webp;base64,BBBB',
    ])
    expect(calls[0]).toEqual(['agent.pictures.request', { agentId: 'a1', messageId: 'm1', text: 'hello' }])

    expect(await messagePictures(client, 'a1', undefined, 'only text')).toEqual([
      'data:image/png;base64,AAAA',
      'data:image/webp;base64,BBBB',
    ])
    expect(calls[1]).toEqual(['agent.pictures.request', { agentId: 'a1', text: 'only text' }])

    expect(await messagePictures(client, 'a1', 'fail')).toEqual([])
  })
})
