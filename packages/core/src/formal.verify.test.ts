// Executable formal verification & bounded model checking for @aries/core invariants (C1–C7 + Myers optimality).

import { describe, expect, it } from 'vitest'
import { alertsBetween } from './attention'
import { uploadName } from './conversation'
import { classifyUnifiedDiff, editCountsOf, unifiedDiffLines } from './diff'
import { parsePatch } from './diffView'
import { made } from './fold'
import { parseLeadingModelMentions, splitModelMentions } from './mentions'
import { type Agent, agentOf, type Provider } from './model'
import { rowStatus, workspaceConversations } from './sidebar'
import { fileOfLink, quotePieces } from './text'
import { applyLive, type Item } from './timeline'

function mkAgent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    workspaceId: 'ws-1',
    title: 'Conv',
    provider: 'claude',
    cwd: '/repo',
    modes: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    status: 'idle',
    requiresAttention: false,
    archived: false,
    pinned: false,
    pending: [],
    lastUserMessageAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('Formal verification: @aries/core invariants (C1–C7 & Myers optimality)', () => {
  it('C1: agentOf recognizes both aries.schedule-id and legacy paseo.schedule-id', () => {
    const a1 = agentOf({ id: 'a1', labels: { 'aries.schedule-id': 'sched-1' } })
    const a2 = agentOf({ id: 'a2', labels: { 'paseo.schedule-id': 'sched-2' } })
    const a3 = agentOf({ id: 'a3', labels: {} })
    expect(a1?.scheduled).toBe(true)
    expect(a2?.scheduled).toBe(true)
    expect(a3?.scheduled).toBe(false)
  })

  it('C2: splitModelMentions never matches inside hyphenated/slashed/plus tokens', () => {
    const providers: Provider[] = [
      { id: 'codex', label: 'Codex', status: 'ready', enabled: true, signedIn: true, models: [], modes: [] },
    ]
    // Preceded by word, dot, slash, hyphen, or plus => MUST NOT match
    for (const prefix of ['a', '0', '.', '_', '%', '+', '-', '/']) {
      const text = `user${prefix}@codex please check`
      const segments = splitModelMentions(text, providers)
      const mentions = segments.filter((s) => 'mention' in s)
      expect(mentions, `prefix=${JSON.stringify(prefix)} must not trigger mention`).toEqual([])
    }
    // Preceded by start, whitespace, or CJK punctuation => MUST match
    for (const prefix of ['', ' ', '\n', '(', '（', '：']) {
      const text = `${prefix}@codex review this`
      const segments = splitModelMentions(text, providers)
      const mentions = segments.filter((s) => 'mention' in s)
      expect(mentions.length, `prefix=${JSON.stringify(prefix)} must trigger mention`).toBe(1)
      if ('mention' in mentions[0]) expect(mentions[0].mention.provider).toBe('codex')
    }
  })

  it('C3: alertsBetween fires needs-you for supervised workers and full alerts for promoted workers', () => {
    const perm = { id: 'p1', kind: 'permission' as const, title: 'Bash', description: 'ls', actions: [] }
    const supBefore = { w1: mkAgent({ id: 'w1', parentId: 'r1', status: 'running' }) }
    const supAsked = { w1: mkAgent({ id: 'w1', parentId: 'r1', status: 'running', pending: [perm] }) }
    const supDone = { w1: mkAgent({ id: 'w1', parentId: 'r1', status: 'idle' }) }

    // Supervised worker asking permission MUST alert
    expect(alertsBetween(supBefore, supAsked)).toMatchObject([{ kind: 'needs-you', agent: { id: 'w1' } }])
    // Supervised worker merely finishing MUST NOT alert (parent speaks for it)
    expect(alertsBetween(supBefore, supDone)).toEqual([])

    // Promoted worker (has parentId but visibility === 'promoted') gets full alerts
    const promBefore = {
      p1: mkAgent({ id: 'p1', parentId: 'r1', status: 'running', lineage: { visibility: 'promoted' } }),
    }
    const promDone = {
      p1: mkAgent({ id: 'p1', parentId: 'r1', status: 'idle', lineage: { visibility: 'promoted' } }),
    }
    expect(alertsBetween(promBefore, promDone)).toMatchObject([{ kind: 'finished', agent: { id: 'p1' } }])
  })

  it('C4: rowStatus rolls up recursively to arbitrary depth and terminates on cyclic parent graphs', () => {
    const perm = { id: 'p1', kind: 'permission' as const, title: 'Approve', description: '', actions: [] }
    // 5-level chain: a0 -> a1 -> a2 -> a3 -> a4 (needs-you at depth 4)
    const chain: Record<string, Agent> = {
      a0: mkAgent({ id: 'a0', status: 'idle' }),
      a1: mkAgent({ id: 'a1', parentId: 'a0', status: 'idle' }),
      a2: mkAgent({ id: 'a2', parentId: 'a1', status: 'idle' }),
      a3: mkAgent({ id: 'a3', parentId: 'a2', status: 'running' }),
      a4: mkAgent({ id: 'a4', parentId: 'a3', status: 'running', pending: [perm] }),
    }
    expect(rowStatus(chain.a0, chain)).toBe('needs-you')

    // Cyclic supervised graph MUST terminate cleanly without infinite recursion
    const cyclic: Record<string, Agent> = {
      c1: mkAgent({ id: 'c1', parentId: 'c2', status: 'idle' }),
      c2: mkAgent({ id: 'c2', parentId: 'c1', status: 'running' }),
    }
    expect(rowStatus(cyclic.c1, cyclic)).toBe('running')

    // workspaceConversations forwards `open` so currently opened scheduled workspace is visible
    const schedAgents: Record<string, Agent> = {
      s1: mkAgent({ id: 's1', workspaceId: 'ws-sched', scheduled: true }),
    }
    expect(workspaceConversations(schedAgents, 'ws-sched')).toEqual([])
    expect(workspaceConversations(schedAgents, 'ws-sched', 'ws-sched')).toHaveLength(1)
  })

  it('C5: fileOfLink decodes %2e%2e before normalize and quotePieces obeys CommonMark fence lengths', () => {
    // Percent-encoded traversal is normalized (no raw `..` segments left in path)
    const resolved = fileOfLink('%2e%2e/secret.txt', '/Users/me/project')
    expect(resolved).toBe('/Users/me/secret.txt')
    expect(resolved).not.toContain('..')

    // 4-backtick outer fence MUST NOT be prematurely closed by inner 3-backtick fence
    const md = ['````markdown', '```', '> not a quote inside fence', '```', '````', '> real quote'].join('\n')
    const pieces = quotePieces(md)
    const quoted = pieces.filter((p) => p.quoted !== undefined)
    expect(quoted).toHaveLength(1)
    expect(quoted[0].quoted).toBe('real quote')
  })

  it('C6: uploadName enforces <= 200 UTF-8 bytes without splitting surrogate pairs; applyLive keeps repeated user msgs', () => {
    const utf8Bytes = (s: string) => {
      let n = 0
      for (const ch of s) {
        const cp = ch.codePointAt(0) ?? 0
        n += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
      }
      return n
    }
    const adversarialNames = [
      '中'.repeat(120) + '.txt',
      '🚀'.repeat(80) + '.png',
      'a'.repeat(179) + '🚀' + 'b'.repeat(40),
      '/var/folders/x/' + '🧪测试'.repeat(60) + '.pdf',
    ]
    for (const raw of adversarialNames) {
      const out = uploadName(raw)
      expect(utf8Bytes(out), `UTF-8 byte length exceeded 200 for ${raw.slice(0, 20)}`).toBeLessThanOrEqual(200)
      // Verify zero lone UTF-16 surrogates (well-formed Unicode string)
      for (let i = 0; i < out.length; i++) {
        const code = out.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = out.charCodeAt(i + 1)
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
          i++
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false)
        }
      }
    }

    // applyLive: distinct messageIds with identical text MUST NOT be deduplicated
    const m1: Item = { kind: 'user', text: 'yes', messageId: 'id-1' }
    const m2: Item = { kind: 'user', text: 'yes', messageId: 'id-2' }
    const m1Echo: Item = { kind: 'user', text: 'yes', messageId: 'id-1' }
    const afterTwo = applyLive(applyLive([], m1), m2)
    expect(afterTwo).toHaveLength(2)
    expect(applyLive(afterTwo, m1Echo)).toHaveLength(2)
  })

  it('C7 & Exhaustive Myers Optimality Proof: countsCache keys detailType, diff --git resets hunks, Myers == LCS DP', () => {
    // countsCache keyed by detailType: querying same detail object as 'write' then 'edit' returns distinct exact counts
    const detail: Record<string, unknown> = { content: 'a\nb\nc\n', oldString: 'x\n', newString: 'y\nz\n' }
    expect(editCountsOf(detail, 'write')).toEqual([3, 0])
    expect(editCountsOf(detail, 'edit')).toEqual([2, 1])

    // Multi-file diff with truncated first hunk followed by `diff --git ` resets hunk state
    const multi = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,5 +1,5 @@',
      '-old',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1,1 +1,1 @@',
      '+new',
    ]
    const classified = classifyUnifiedDiff(multi)
    expect(classified[5]).toEqual({ kind: 'meta', text: 'diff --git a/b.ts b/b.ts' })
    expect(classified[6].kind).toBe('meta')
    expect(classified[7].kind).toBe('meta')
    expect(classified[8].kind).toBe('hunk')
    expect(classified[9].kind).toBe('add')

    // Exhaustive optimality proof: for ALL pairs of binary strings (a, b) of length <= 4
    // (total (2^5 - 1)^2 = 961 pairs), Myers `added + removed` equals exact shortest edit distance (n + m - 2*LCS)!
    const allStrings: string[][] = [[]]
    for (let len = 1; len <= 4; len++) {
      for (let mask = 0; mask < 1 << len; mask++) {
        const arr: string[] = []
        for (let bit = 0; bit < len; bit++) arr.push((mask & (1 << bit)) !== 0 ? 'B' : 'A')
        allStrings.push(arr)
      }
    }
    const lcsLen = (a: string[], b: string[]): number => {
      const dp = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1))
      for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
          dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
        }
      }
      return dp[a.length][b.length]
    }
    for (const a of allStrings) {
      for (const b of allStrings) {
        const oldText = a.length ? `${a.join('\n')}\n` : ''
        const newText = b.length ? `${b.join('\n')}\n` : ''
        const { added, removed } = unifiedDiffLines(oldText, newText)
        const optimalDist = a.length + b.length - 2 * lcsLen(a, b)
        expect(added + removed).toBe(optimalDist)
      }
    }
  })

  it('Review regressions (P1-9, P1-10, P1-11, P2-1): parsePatch, made Office exts, Unicode & long mentions', () => {
    // P1-9: parsePatch preserves hunk body lines starting with --- and +++
    const patch = [
      'diff --git a/doc.md b/doc.md',
      '--- a/doc.md',
      '+++ b/doc.md',
      '@@ -1,1 +1,1 @@',
      '---old',
      '+++new',
    ].join('\n')
    const parsed = parsePatch(patch)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].deletions).toBe(1)
    expect(parsed[0].additions).toBe(1)
    expect(parsed[0].hunks[0].lines).toEqual([
      { kind: 'remove', content: '--old' },
      { kind: 'add', content: '++new' },
    ])

    // P1-10: made() detects .docx, .xlsx, .pptx produced via shell output (longest-first ext matching)
    for (const file of ['report.docx', 'budget.xlsx', 'deck.pptx']) {
      const items: Item[] = [
        {
          kind: 'tool',
          callId: 't1',
          name: 'Bash',
          detailType: 'shell',
          summary: `wrote ${file}`,
          detail: {},
          status: 'completed',
        },
        { kind: 'assistant', text: `Created \`${file}\` for you.` },
      ]
      expect(made(items), `made() must detect ${file}`).toEqual([file])
    }

    // P1-11: Unicode expanding lowercase (İ -> i\u0307) must not shift offsets; >128-char custom model IDs must not truncate
    const providers: Provider[] = [
      {
        id: 'codex',
        label: 'Codex',
        status: 'ready',
        enabled: true,
        signedIn: true,
        models: [{ id: 'gpt-large', label: 'Large Model', description: '', isDefault: false, thinking: [] }],
        modes: [],
      },
      {
        id: 'claude',
        label: 'Claude',
        status: 'ready',
        enabled: true,
        signedIn: true,
        models: [],
        modes: [],
      },
    ]
    const parts = splitModelMentions('İ @Codex:Large Model check this', providers)
    const mentionPart = parts.find((p) => 'mention' in p)
    expect(mentionPart && 'mention' in mentionPart ? mentionPart.mention : null).toEqual({
      provider: 'codex',
      model: 'gpt-large',
    })

    const longId = `org/${'m'.repeat(125)}`
    expect(longId.length).toBe(129)
    const dispatch = parseLeadingModelMentions(`@Codex:${longId} review this`, providers)
    expect(dispatch).toEqual({
      targets: [{ provider: 'codex', model: longId }],
      prompt: 'review this',
    })

    // R2 P1-6: Comma-separated filenames stay strictly linear O(N) (no quadratic walk-back)
    const csvNames = Array.from({ length: 4000 }, (_, i) => `file_${i}.pdf`).join(',')
    const t0 = Date.now()
    const found = made([
      {
        kind: 'tool',
        callId: 't-csv',
        name: 'Bash',
        detailType: 'shell',
        summary: csvNames,
        detail: {},
        status: 'completed',
      },
      { kind: 'assistant', text: 'Generated `file_0.pdf` and `file_3999.pdf`.' },
    ])
    const elapsedMs = Date.now() - t0
    expect(found).toEqual(['file_0.pdf', 'file_3999.pdf'])
    expect(elapsedMs).toBeLessThan(100)

    // R3 P1-5 & R4 P1-3: Preserve exact filenames containing `,` or `;` (even right after another ext) alongside fast list scanning
    for (const tricky of ['sales,final.pdf', 'q1;summary.pdf', 'draft.pdf,final.pdf', 'draft.pdf;final.pdf']) {
      const items: Item[] = [
        {
          kind: 'tool',
          callId: `t-${tricky}`,
          name: 'Bash',
          detailType: 'shell',
          summary: `wrote ${tricky}`,
          detail: {},
          status: 'completed',
        },
        { kind: 'assistant', text: `Created \`${tricky}\` for you.` },
      ]
      expect(made(items), `made() must preserve exact filename ${tricky}`).toEqual([tricky])
    }
    const mixed = made([
      {
        kind: 'tool',
        callId: 't-mixed',
        name: 'Bash',
        detailType: 'shell',
        summary: `${Array.from({ length: 40 }, (_, i) => `item_${i}.pdf`).join(',')},sales,final.pdf`,
        detail: {},
        status: 'completed',
      },
      { kind: 'assistant', text: 'Wrote `item_0.pdf` and `sales,final.pdf`.' },
    ])
    expect(mixed).toEqual(['item_0.pdf', 'sales,final.pdf'])
  })
})
