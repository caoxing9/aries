import type { Agent } from './model'
import type { Item } from './timeline'
import { describe, expect, it } from 'vitest'
import {
  boardKindLabel,
  chatTime,
  compactionLabels,
  CONTEXT_MARK,
  conversationContext,
  referredNames,
  splitConversationMentions,
  elapsed,
  elapsedLive,
  formatBytes,
  formatElapsedMs,
  gist,
  runTime,
  fileOf,
  fileOfLink,
  fileSize,
  isPath,
  messageWords,
  middleCut,
  quotePieces,
  retryWords,
  splitNotes,
  splitQuotes,
  tookLabel,
  withNotes,
  withQuotes,
  workedLabel,
} from './text'

describe('compaction labels', () => {
  const item = {
    kind: 'compaction',
    status: 'completed',
    trigger: 'auto',
    beforeTokens: 172000,
    afterTokens: 46000,
  } as const

  it('shows changes only from real readings and keeps exact counts available', () => {
    const labels = compactionLabels({ ...item, windowTokens: 200000 })
    expect(labels.change).toBe('86% → 23%')
    expect(labels.tokens).toBe('172,000 → 46,000 tokens')
    expect(labels.trigger).toBe('Auto compaction')
    expect(compactionLabels(item).change).toBe(labels.tokens)
    expect(compactionLabels({ ...item, windowTokens: 200000, afterTokens: 171999 }).change).toContain('171,999')
    expect(compactionLabels({ ...item, afterTokens: undefined }).change).toBe('')
    expect(compactionLabels({ ...item, trigger: undefined }).trigger).toBe('')
  })

  it('does not present savings for an unsuccessful or pending attempt', () => {
    for (const status of ['failed', 'canceled', 'loading', 'unconfirmed'] as const) {
      const labels = compactionLabels({ ...item, status, trigger: 'manual' })
      expect(labels.title).not.toBe('Context compacted')
      expect(labels.trigger).toBe('Manual compaction')
      expect(labels.tokens).toBe('')
    }
  })
})

describe("a reply's quotes", () => {
  it('cuts a reply where its quotes are', () => {
    const text =
      'Use this one:\n\n> So true. Once agents can touch real data,\n> it changes.\n\nOr, lighter:\n\n>Agreed!\n'
    expect(quotePieces(text)).toEqual([
      { markdown: 'Use this one:', quoted: undefined },
      {
        markdown: '> So true. Once agents can touch real data,\n> it changes.',
        quoted: 'So true. Once agents can touch real data,\nit changes.',
      },
      { markdown: 'Or, lighter:', quoted: undefined },
      { markdown: '>Agreed!', quoted: 'Agreed!' },
    ])
  })
  it("keeps code's marks", () => {
    const code = 'Run:\n\n```sh\n> not a quote\n```'
    expect(quotePieces(code)).toEqual([{ markdown: code, quoted: undefined }])
  })
})

describe('files a reply names', () => {
  it('reads a link to a file as the file', () => {
    expect(fileOfLink('/Users/me/a.tar.gz')).toBe('/Users/me/a.tar.gz')
    expect(fileOfLink('/Users/me/%E6%8A%A5%E5%91%8A.docx')).toBe('/Users/me/报告.docx')
    expect(fileOfLink('/Users/me/src/a.rs#L12')).toBe('/Users/me/src/a.rs:12')
    expect(fileOfLink('file:///Users/me/%E6%8A%A5%E5%91%8A.html')).toBe('/Users/me/报告.html')
    expect(fileOfLink('file://localhost/Users/me/a.txt')).toBe('/Users/me/a.txt')
    for (const not of ['https://example.com/a/b', '#anchor', 'relative/a', '/single', 'mailto:a@b.c'])
      expect(fileOfLink(not)).toBeNull()
    expect(fileOfLink('Huri-3D%E9%A2%84%E8%A7%88-v3.html', '/Users/me/p')).toBe('/Users/me/p/Huri-3D预览-v3.html')
    expect(fileOfLink('./out/../a.png', '/Users/me/p/')).toBe('/Users/me/p/a.png')
    expect(fileOfLink('../b.md#L3', '/Users/me/p')).toBe('/Users/me/b.md:3')
    for (const not of ['https://example.com/a', '#anchor', 'mailto:a@b.c', '?q=1'])
      expect(fileOfLink(not, '/Users/me/p')).toBeNull()
  })
  it('knows a path and leaves its line out', () => {
    expect(isPath('/usr')).toBe(false)
    expect(isPath('~/notes.md')).toBe(true)
    expect(fileOf('/a/b.rs:12:4')).toBe('/a/b.rs')
  })
  it('cuts a long name in its middle and says sizes as Finder does', () => {
    expect(middleCut('4_stem_cap_mount_for_the_bike.stl', 24)).toBe('4_stem_cap_m…he_bike.stl')
    expect(fileSize(1_500)).toBe('1.5 kB')
    expect(fileSize(2_300_000)).toBe('2.3 MB')
  })
})

describe('notes on a reply', () => {
  it('go ahead of the message and come back', () => {
    const notes = [
      { quote: '截图占页面的 2/3', comment: '竖长的截图放右边吧', draft: false },
      { quote: '两行\n引用', comment: '', draft: false },
      { quote: 'x', comment: '多行\n\n评论', draft: false },
    ]
    const sent = withNotes(notes, '顺便把字体也换了')
    expect(
      sent.startsWith(
        'Notes on your reply:\n\n> 截图占页面的 2/3\n竖长的截图放右边吧\n\n> 两行\n> 引用\n\n> x\n多行\n\n评论\n\n(End of notes)\n\n顺便',
      ),
    ).toBe(true)
    expect(splitNotes(sent)).toEqual([notes, '顺便把字体也换了'])
    expect(withNotes([{ quote: 'd', comment: 'e', draft: true }], 'hi')).toBe('hi')
  })
  it("leave another conversation's words out of a message copied", () => {
    expect(messageWords('look at this\n\n--- The conversation "other" said …')).toBe('look at this')
  })

  it('round-trips quoted context blocks cleanly as plain text, preserves indentation and bracketed sources', () => {
    const quotes = [
      {
        source: 'Stage 2 Review (B3 WorkingMark + B1.1 DiffView)',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        kind: 'reviewer',
        text: '  已完成「Stage 2A」\n    所有单测全绿',
      },
      {
        source: 'Build [API]',
        text: 'Keep worktree deps out of scope',
      },
      {
        source: 'Model-only excerpt',
        model: 'gpt-6.2-sol',
        text: 'Verify fallback model parsing',
      },
    ]
    const wire = withQuotes(quotes, '请顺便把移动端也同步改掉')
    expect(wire).toContain('Referenced context:')
    expect(wire).toContain(
      '### Stage 2 Review (B3 WorkingMark + B1.1 DiffView) [by: antigravity/gemini-4-neon; kind:reviewer]',
    )
    expect(wire).toContain('>   已完成「Stage 2A」\n>     所有单测全绿')
    expect(wire).toContain('### Build [API]\n> Keep worktree deps out of scope')
    expect(wire).toContain('### Model-only excerpt [by: /gpt-6.2-sol]')
    const [parsed, body] = splitQuotes(wire)
    expect(parsed).toEqual(quotes)
    expect(body).toBe('请顺便把移动端也同步改掉')
    expect(messageWords(wire)).toBe('请顺便把移动端也同步改掉')
  })
})

describe('chat timestamps and elapsed duration', () => {
  it('formats centered chat timestamps for today, yesterday, this year, and earlier years', () => {
    const now = new Date(2026, 11, 2, 10, 30)
    const today = new Date(2026, 11, 2, 9, 5).toISOString()
    const yesterday = new Date(2026, 11, 1, 16, 30).toISOString()
    const thisYear = new Date(2026, 10, 20, 8, 4).toISOString()
    const lastYear = new Date(2025, 10, 20, 16, 30).toISOString()

    expect(chatTime(today, now, true)).toBe('09:05')
    expect(chatTime(yesterday, now, true)).toBe('昨天 16:30')
    expect(chatTime(yesterday, now, false)).toBe('Yesterday 16:30')
    expect(chatTime(thisYear, now, true)).toBe('11月20日 08:04')
    expect(chatTime(thisYear, now, false)).toBe('Nov 20, 08:04')
    expect(chatTime(lastYear, now, true)).toBe('2025年11月20日 16:30')
    expect(chatTime(lastYear, now, false)).toBe('Nov 20, 2025 16:30')
    expect(chatTime(undefined, now, true)).toBe('')
    expect(chatTime('not-a-date', now, true)).toBe('')
  })

  it('formats elapsed durations and took labels compactly', () => {
    expect(elapsed(0)).toBe('<1s')
    expect(elapsed(9)).toBe('9s')
    expect(elapsed(60)).toBe('1m')
    expect(elapsed(46 * 60 + 11)).toBe('46m 11s')
    expect(elapsed(3600)).toBe('1h')
    expect(elapsed(3600 + 5 * 60 + 40)).toBe('1h 5m')
    expect(elapsedLive(0)).toBe('0s')
    expect(elapsedLive(12)).toBe('12s')
    expect(formatElapsedMs(75_000)).toBe('1m 15s')
    expect(runTime(0)).toBe('0s')
    expect(runTime(125)).toBe('2m 5s')
    expect(tookLabel(46 * 60 + 11, true)).toBe('用时 46m 11s')
    expect(tookLabel(46 * 60 + 11, false)).toBe('Took 46m 11s')
  })

  it('localizes completed work without inventing a duration', () => {
    expect(workedLabel(undefined, true)).toBe('工作过程')
    expect(workedLabel(0, false)).toBe('Work details')
    expect(workedLabel(37, true)).toBe('工作了 37 秒')
    expect(workedLabel(37, false)).toBe('Worked for 37s')
    expect(workedLabel(125, true)).toBe('工作了 2 分钟 5 秒')
    expect(workedLabel(3600, true)).toBe('工作了 1 小时')
    expect(workedLabel(3901, true)).toBe('工作了 1 小时 5 分钟')
  })

  it('formats host recovery and provider retry statuses', () => {
    expect(
      retryWords({ kind: 'retry', attempt: 1, max: 3, error: 'network issue', delayMs: 3000, source: 'aries' }, true),
    ).toBe('Network interrupted · auto-resuming 1/3 in 3 s')
    expect(
      retryWords(
        {
          kind: 'retry',
          attempt: 1,
          max: 3,
          error: 'network issue',
          delayMs: 4000,
          source: 'aries',
          waitingForNetwork: true,
        },
        true,
      ),
    ).toBe('Waiting for network · retry 1/3')
    expect(
      retryWords(
        { kind: 'retry', attempt: 1, max: 3, error: 'network issue', delayMs: 0, source: 'aries', resuming: true },
        true,
      ),
    ).toBe('Network interrupted · resuming (1/3)…')
    expect(
      retryWords({ kind: 'retry', attempt: 1, max: 3, error: 'network issue', delayMs: 3000, source: 'aries' }, false),
    ).toBe('Network interrupted · retried 1 time')
    expect(
      retryWords({ kind: 'retry', attempt: 2, max: 0, error: 'stream dropped', delayMs: 0, source: 'codex' }, true),
    ).toBe('Request failed (stream dropped) · retrying (2)')
  })
})

describe('conversation mentions', () => {
  const sent =
    '《Disk Space》 阅读后面的会话，《不是它》\n\n--- The conversation "Disk Space" (claude in /x), which this message refers to:\n[user] hi\n---'
  it('names the conversations whose words follow', () => {
    expect([...referredNames(sent)]).toEqual(['Disk Space'])
    expect(referredNames('《Disk Space》 alone').size).toBe(0)
  })
  it('cuts out only those names', () => {
    const words = sent.slice(0, sent.indexOf(CONTEXT_MARK))
    expect(splitConversationMentions(words, referredNames(sent))).toEqual([
      { conversation: 'Disk Space' },
      { text: ' 阅读后面的会话，《不是它》' },
    ])
    expect(splitConversationMentions('《a》', new Set())).toEqual([{ text: '《a》' }])
  })
  it('gives the last messages of the conversation, its record and its id', () => {
    const agent = { id: 'a1', title: 'Disk Space', provider: 'claude', cwd: '/x/y', sessionId: 's1' } as Agent
    const items = [
      { kind: 'user', text: 'old' },
      ...Array.from({ length: 11 }, (_, i) => ({ kind: 'assistant', text: `r${i}` })),
      { kind: 'user', text: 'x'.repeat(1300) },
      { kind: 'user', text: '  ' },
    ] as unknown as Item[]
    const out = conversationContext(agent, items)
    expect([...referredNames(`《Disk Space》\n\n${out}`)]).toEqual(['Disk Space'])
    expect(out).not.toContain('[user] old')
    expect(out).toContain('[assistant] r0\n')
    expect(out).toContain(`[user] ${'x'.repeat(1200)}…\n`)
    expect(out).toContain('~/.claude/projects/-x-y/s1.jsonl')
    expect(out).toContain('\nAries conversation id: a1\n')
    expect(conversationContext(agent, [])).toContain('(None of its messages are at hand here.)')
  })

  it('formats byte sizes and board item kinds', () => {
    expect(formatBytes(undefined)).toBe('0 B')
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(boardKindLabel('verdict')).toBe('Verdict')
    expect(boardKindLabel('file')).toBe('File')
    expect(boardKindLabel('diff')).toBe('Diff')
    expect(boardKindLabel('memo')).toBe('Memo')
  })

  it('computes gist first/last lines accurately and avoids quadratic regex backtracking', () => {
    expect(gist('\n\n  # First [link](https://example.com)  \n\n  Last **bold**  \n', false)).toBe('First link')
    expect(gist('\n\n  # First [link](https://example.com)  \n\n  Last **bold**  \n', true)).toBe('Last bold')
    expect(gist('   \n  \n  ', false)).toBe('')

    const t0 = Date.now()
    expect(quotePieces(`a${'\n'.repeat(30_000)}b`)).toHaveLength(1)
    expect(withQuotes([{ source: 's', text: `${' '.repeat(30_000)}a` }], '')).toContain('> ')
    expect(gist('['.repeat(30_000), false, 16)).toBe(`${'['.repeat(15)}…`)
    expect(Date.now() - t0).toBeLessThan(100)
  })
})
