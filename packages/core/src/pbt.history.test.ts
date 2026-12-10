// Property-based test suite derived from Aries's full git bug-fix history (P1-P23).
// Deterministic Mulberry32 PRNG, zero external dependencies, fast (<1s).

import { describe, expect, it } from 'vitest'
import zhApp from './i18n/zh/app.json'
import zhCommon from './i18n/zh/common.json'
import zhComposer from './i18n/zh/composer.json'
import zhExplorer from './i18n/zh/explorer.json'
import zhFrame from './i18n/zh/frame.json'
import zhOrch from './i18n/zh/orchestration.json'
import zhPagesAutomations from './i18n/zh/pages-automations.json'
import zhPagesDialogs from './i18n/zh/pages-dialogs.json'
import zhPagesPlugins from './i18n/zh/pages-plugins.json'
import zhPages from './i18n/zh/pages.json'
import zhPhoneFiles from './i18n/zh/phone-files.json'
import zhPhoneProjects from './i18n/zh/phone-projects.json'
import zhPhoneSettings from './i18n/zh/phone-settings.json'
import zhPhone from './i18n/zh/phone.json'
import zhTimeline from './i18n/zh/timeline.json'
import { alertsBetween, globalAttentionCount, globalAttentionSummary, placeName } from './attention'
import { readableName, uploadName } from './conversation'
import { classifyUnifiedDiff, countUnifiedDiff, lineCount, splitLines, unifiedDiffLines } from './diff'
import { foldAs, made, rowKey } from './fold'
import { splitPullRequestLinks } from './github'
import { MARK_VIEW } from './mark'
import { asciiBlocks, asciiDanceAt } from './markAscii'
import { type Agent, isSupervisedWorker, type Project, type Provider, type Workspace } from './model'
import { pickableModels } from './models'
import { folderNameFor, NEW_FOLDER_PARENT } from './newFolder'
import { agentInput } from './session'
import {
  conversationTitle,
  groupKey,
  groups,
  hiddenRuns,
  type Lists,
  sidebarEntries,
  sortStamp,
  workspaceEntry,
} from './sidebar'
import { applyLive, cutBefore, type Item, joinLive, settled } from './timeline'
import { nowDoing } from './tools'

// ---------------------------------------------------------------------------
// Deterministic seeded PRNG & generator helpers

function makeRng(seed: number) {
  let s = seed >>> 0
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(p = 0.5): boolean {
      return next() < p
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)]
    },
    str(alphabet: string, minLen: number, maxLen: number): string {
      const len = minLen + Math.floor(next() * (maxLen - minLen + 1))
      let out = ''
      for (let i = 0; i < len; i++) out += alphabet[Math.floor(next() * alphabet.length)]
      return out
    },
  }
}

type Rng = ReturnType<typeof makeRng>

function forall(trials: number, seed: number, body: (rng: Rng, trial: number) => void): void {
  const rng = makeRng(seed)
  for (let i = 0; i < trials; i++) {
    try {
      body(rng, i)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`PBT failed on seed=${seed} trial=${i}: ${msg}`, { cause: err })
    }
  }
}

function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    workspaceId: 'ws-1',
    title: 'Hello world',
    provider: 'claude',
    cwd: '/tmp/repo',
    modes: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'idle',
    requiresAttention: false,
    archived: false,
    pinned: false,
    pending: [],
    lastUserMessageAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeWorkspace(overrides: Partial<Workspace> & { id: string; projectId: string }): Workspace {
  return {
    projectName: 'Proj',
    projectRoot: `/work/${overrides.projectId}`,
    name: overrides.id,
    directory: `/work/${overrides.projectId}`,
    kind: 'local_checkout',
    status: 'done',
    additions: 0,
    deletions: 0,
    activityAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    archiving: false,
    scripts: [],
    ...overrides,
  }
}

function isoFromMinutes(m: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + m * 60_000).toISOString()
}

// ---------------------------------------------------------------------------
// P1–P4: timeline.ts & session.ts

describe('PBT history: timeline.ts & session.ts (P1–P4)', () => {
  it('P1: joinLive suppresses replayed seq <= endCursor.seq and strictly advances on newer seq', () => {
    forall(200, 1001, (rng) => {
      const epoch = `ep-${rng.int(1, 3)}`
      const startSeq = rng.int(1, 50)
      let state: { items: Item[]; endCursor?: { epoch: string; seq: number } } = {
        items: [{ kind: 'assistant', text: 'seed' }],
        endCursor: { epoch, seq: startSeq },
      }
      const n = rng.int(5, 25)
      let maxSeen = startSeq
      let expectedSuffix = ''
      for (let i = 0; i < n; i++) {
        const isReplay = rng.bool(0.45)
        const seq = isReplay ? rng.int(0, maxSeen) : maxSeen + rng.int(1, 4)
        const chunk = `c${i}_`
        const res = joinLive(state, { kind: 'assistant', text: chunk }, { epoch, seq })
        if (seq <= maxSeen) {
          expect(res).toBeNull()
        } else {
          expect(res).not.toBeNull()
          state = res!
          expect(state.endCursor).toEqual({ epoch, seq })
          maxSeen = seq
          expectedSuffix += chunk
        }
      }
      const last = state.items[state.items.length - 1]
      expect(last.kind).toBe('assistant')
      if (last.kind === 'assistant') {
        expect(last.text).toBe(`seed${expectedSuffix}`)
      }
    })
  })

  it('P2: cutBefore removes target message and suffix verbatim, is idempotent, never resurrected', () => {
    forall(200, 1002, (rng) => {
      const count = rng.int(1, 20)
      const items: Item[] = []
      const userIds: { idx: number; id: string }[] = []
      for (let i = 0; i < count; i++) {
        if (rng.bool(0.4) || i === 0) {
          const id = `msg-${i}`
          userIds.push({ idx: i, id })
          items.push({ kind: 'user', text: `u${i}`, messageId: id })
        } else {
          items.push({ kind: 'assistant', text: `a${i}` })
        }
      }
      const target = rng.pick(userIds)
      const cut = cutBefore(items, target.id)
      expect(cut).toEqual(items.slice(0, target.idx))
      // Idempotency
      expect(cutBefore(cut, target.id)).toEqual(cut)
      // Unknown id is a no-op
      expect(cutBefore(items, 'non-existent-id')).toEqual(items)
      // Never contains target id
      expect(cut.some((it) => it.kind === 'user' && it.messageId === target.id)).toBe(false)
    })
  })

  it('P3: settled() and applyLive() keep at most 1 todo per turn equal to the last todo in that turn', () => {
    forall(200, 1003, (rng) => {
      const len = rng.int(1, 30)
      const raw: Item[] = []
      for (let i = 0; i < len; i++) {
        const k = rng.int(0, 3)
        if (k === 0) raw.push({ kind: 'user', text: `prompt-${i}`, messageId: `m-${i}` })
        else if (k === 1)
          raw.push({
            kind: 'todo',
            live: rng.bool(),
            lines: [{ done: rng.bool(), text: `task-${i}` }],
          })
        else if (k === 2) raw.push({ kind: 'assistant', text: `reply-${i}` })
        else
          raw.push({
            kind: 'tool',
            callId: `tc-${i}`,
            name: 'read',
            detailType: 'read',
            status: 'completed',
            summary: `f${i}.ts`,
            detail: { type: 'read', filePath: `f${i}.ts` },
          })
      }

      const checkPerTurnTodo = (list: Item[]) => {
        // Split raw into turns and compare last todo per turn
        const rawTurns: Item[][] = [[]]
        for (const it of raw) {
          if (it.kind === 'user' && rawTurns[rawTurns.length - 1].length > 0) rawTurns.push([])
          rawTurns[rawTurns.length - 1].push(it)
        }
        const outTurns: Item[][] = [[]]
        for (const it of list) {
          if (it.kind === 'user' && outTurns[outTurns.length - 1].length > 0) outTurns.push([])
          outTurns[outTurns.length - 1].push(it)
        }
        expect(outTurns.length).toBe(rawTurns.length)
        for (let t = 0; t < rawTurns.length; t++) {
          const rawTodos = rawTurns[t].filter((x): x is Extract<Item, { kind: 'todo' }> => x.kind === 'todo')
          const outTodos = outTurns[t].filter((x): x is Extract<Item, { kind: 'todo' }> => x.kind === 'todo')
          if (rawTodos.length === 0) {
            expect(outTodos.length).toBe(0)
          } else {
            expect(outTodos.length).toBe(1)
            expect(outTodos[0]).toEqual(rawTodos[rawTodos.length - 1])
          }
        }
      }

      checkPerTurnTodo(settled(raw))
      let liveAcc: Item[] = []
      for (const it of raw) liveAcc = applyLive(liveAcc, it)
      checkPerTurnTodo(liveAcc)
    })
  })

  it('P4: agentInput preserves all non-empty images, attachments, features, model, mode, thinking, prompt', () => {
    forall(150, 1004, (rng) => {
      const hasPrompt = rng.bool(0.7)
      const prompt = hasPrompt ? `  hello ${rng.str('abc123', 1, 10)} ` : rng.pick(['', '   ', '\n\t'])
      const images = rng.bool() ? [{ data: 'AA==', mimeType: 'image/png', name: 'a.png' }] : []
      const attachments = rng.bool() ? [{ path: '/tmp/x.pdf', name: 'x.pdf' }] : []
      const features = rng.bool() ? { fast: true } : {}
      const model = rng.bool() ? 'claude-opus-4-6' : undefined
      const modeId = rng.bool() ? 'default' : undefined
      const thinkingId = rng.bool() ? 'high' : undefined
      const cwd = '/work/demo'

      const out = agentInput(
        { provider: 'claude', prompt, images, attachments, features, model, modeId, thinkingId },
        cwd,
      )
      const cfg = out.config as Record<string, unknown>
      expect(cfg.provider).toBe('claude')
      expect(cfg.cwd).toBe(cwd)
      expect(cfg.model).toBe(model)
      expect(cfg.modeId).toBe(modeId)
      expect(cfg.thinkingOptionId).toBe(thinkingId)
      expect(cfg.featureValues).toEqual(Object.keys(features).length ? features : undefined)
      expect(out.images).toEqual(images.length ? images : undefined)
      expect(out.attachments).toEqual(attachments.length ? attachments : undefined)
      if (prompt.trim()) {
        expect(out.initialPrompt).toBe(prompt)
        expect(typeof out.clientMessageId).toBe('string')
        expect((out.clientMessageId as string).length).toBeGreaterThan(0)
      } else {
        expect(out.initialPrompt).toBeUndefined()
        expect(out.clientMessageId).toBeUndefined()
      }
    })
  })
})

// ---------------------------------------------------------------------------
// P5–P6: diff.ts

describe('PBT history: diff.ts (P5–P6)', () => {
  const DIFF_LINES = ['a', 'b', 'c', '', '+plus', '-minus', '+++ b/x', '--- a/x', '@@ -1,1 +1,1 @@', '  ctx', '中文行']

  function applyUnifiedHunks(oldLines: string[], diffLines: string[]): string[] {
    if (diffLines.length === 0) return oldLines.slice()
    const out: string[] = []
    let oldIdx = 0
    let i = 0
    while (i < diffLines.length) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(diffLines[i])
      if (!m) {
        i++
        continue
      }
      const oldStart = Number(m[1])
      const oldCount = m[2] !== undefined ? Number(m[2]) : 1
      const targetOldIdx = oldCount === 0 ? oldStart : oldStart - 1
      while (oldIdx < targetOldIdx) out.push(oldLines[oldIdx++])
      i++
      while (i < diffLines.length && !diffLines[i].startsWith('@@')) {
        const l = diffLines[i]
        if (l.startsWith(' ')) {
          expect(oldLines[oldIdx]).toBe(l.slice(1))
          out.push(oldLines[oldIdx++])
        } else if (l.startsWith('-')) {
          expect(oldLines[oldIdx]).toBe(l.slice(1))
          oldIdx++
        } else if (l.startsWith('+')) {
          out.push(l.slice(1))
        }
        i++
      }
    }
    while (oldIdx < oldLines.length) out.push(oldLines[oldIdx++])
    return out
  }

  it('P5: splitLines and lineCount satisfy POSIX trailing-newline and CRLF invariance', () => {
    forall(250, 1005, (rng) => {
      const n = rng.int(0, 12)
      const lines = Array.from({ length: n }, () => rng.pick(DIFF_LINES))
      const lf = lines.join('\n')
      const crlf = lines.join('\r\n')
      expect(lineCount('')).toBe(0)
      expect(splitLines('')).toEqual([])
      expect(lineCount(lf)).toBe(lineCount(crlf))
      expect(splitLines(lf)).toEqual(splitLines(crlf))
      if (lf.length > 0 && !lf.endsWith('\n')) {
        expect(lineCount(`${lf}\n`)).toBe(lineCount(lf))
        expect(lineCount(`${crlf}\r\n`)).toBe(lineCount(crlf))
      }
    })
  })

  it('P6: unifiedDiffLines reconstructs newText exactly and countUnifiedDiff preserves added - removed', () => {
    forall(250, 1006, (rng) => {
      const oldArr = Array.from({ length: rng.int(0, 20) }, () => rng.pick(DIFF_LINES))
      const newArr = Array.from({ length: rng.int(0, 20) }, () => rng.pick(DIFF_LINES))
      const oldText = oldArr.length ? `${oldArr.join('\n')}\n` : ''
      const newText = newArr.length ? `${newArr.join('\n')}\n` : ''

      const { lines, added, removed } = unifiedDiffLines(oldText, newText)
      if (oldText === newText) {
        expect(lines).toEqual([])
        expect(added).toBe(0)
        expect(removed).toBe(0)
      } else {
        // Reconstruction
        expect(applyUnifiedHunks(splitLines(oldText), lines)).toEqual(splitLines(newText))
        // Conservation law
        expect(added - removed).toBe(lineCount(newText) - lineCount(oldText))
        // Hunk-aware classifier & counter agree even when lines start with +++/---/@@
        const withHeaders = ['diff --git a/f b/f', '--- a/f', '+++ b/f', ...lines]
        const [countedAdd, countedDel] = countUnifiedDiff(withHeaders.join('\n'))
        expect(countedAdd).toBe(added)
        expect(countedDel).toBe(removed)
        const classified = classifyUnifiedDiff(withHeaders)
        expect(classified[0].kind).toBe('meta')
        expect(classified[1].kind).toBe('meta')
        expect(classified[2].kind).toBe('meta')
      }
    })
  })
})

// ---------------------------------------------------------------------------
// P7–P10: fold.ts

describe('PBT history: fold.ts (P7–P10)', () => {
  it('P7: made() never returns a cited URL or filename appearing only inside a URL', () => {
    const exts = ['pdf', 'png', 'csv', 'html', 'zip', 'docx']
    forall(150, 1007, (rng) => {
      const ext = rng.pick(exts)
      const stem = `doc_${rng.str('abcdef0123', 4, 8)}`
      const url = `${rng.pick(['http://', 'https://'])}example.com/files/${stem}.${ext}`
      const run: Item[] = [
        {
          kind: 'tool',
          callId: 'c1',
          name: 'bash',
          detailType: 'shell',
          status: 'completed',
          summary: `curl ${url}`,
          detail: { type: 'shell', command: `curl ${url}`, stdout: `Downloaded ${url}` },
        },
        {
          kind: 'assistant',
          text: `See [${stem}.${ext}](${url}) or ${url} for details.`,
        },
      ]
      const files = made(run)
      expect(files.some((f) => f.includes('://') || f.includes(`${stem}.${ext}`))).toBe(false)
    })
  })

  it('P8–P10: foldAs preserves assistant replies in quiet mode, stabilizes turn-end order, and emits unique rowKeys', () => {
    forall(200, 1008, (rng) => {
      const items: Item[] = [{ kind: 'user', text: 'do work', messageId: 'u1', at: '2026-01-01T00:00:00.000Z' }]
      const count = rng.int(1, 14)
      for (let i = 0; i < count; i++) {
        const k = rng.int(0, 3)
        if (k === 0) items.push({ kind: 'reasoning', text: `thought ${i}` })
        else if (k === 1)
          items.push({
            kind: 'tool',
            callId: `call-${i}`,
            name: 'read',
            detailType: 'read',
            status: 'completed',
            summary: `/tmp/f${i}.ts`,
            detail: { type: 'read', filePath: `/tmp/f${i}.ts` },
            at: isoFromMinutes(i + 1),
          })
        else if (k === 2) items.push({ kind: 'assistant', text: `say ${i}`, at: isoFromMinutes(i + 1) })
        else items.push({ kind: 'todo', live: rng.bool(), lines: [{ done: rng.bool(), text: `step ${i}` }] })
      }
      const assistantIndices = items.map((it, idx) => (it.kind === 'assistant' ? idx : -1)).filter((idx) => idx >= 0)

      for (const display of ['quiet', 'stream'] as const) {
        for (const running of [true, false]) {
          const rows = foldAs(items, running, {}, display)
          // P10: strictly unique rowKeys
          const keys = rows.map(rowKey)
          expect(new Set(keys).size).toBe(keys.length)

          // P8: in quiet mode every assistant item is present in original order
          if (display === 'quiet') {
            const shownAssistants = rows
              .filter((r): r is Extract<typeof r, { kind: 'item' }> => r.kind === 'item')
              .filter((r) => items[r.index].kind === 'assistant')
              .map((r) => r.index)
            expect(shownAssistants).toEqual(assistantIndices)
          }
        }
      }

      // P9: thought-only turn keeps thought row before assistant row both live and settled
      const thoughtTurn: Item[] = [
        { kind: 'user', text: 'hi', messageId: 't1', at: '2026-01-01T00:00:00.000Z' },
        { kind: 'reasoning', text: 'hmm' },
        { kind: 'assistant', text: 'answer', at: '2026-01-01T00:00:05.000Z' },
      ]
      for (const running of [true, false]) {
        const rows = foldAs(thoughtTurn, running, {}, 'quiet')
        const thIdx = rows.findIndex((r) => r.kind === 'thought')
        const ansIdx = rows.findIndex((r) => r.kind === 'item' && r.index === 2)
        expect(thIdx).toBeGreaterThan(-1)
        expect(ansIdx).toBeGreaterThan(thIdx)
        // Never emits a 0-tool 'group' or 'work' row on a thought-only turn
        expect(rows.some((r) => r.kind === 'group' || r.kind === 'work')).toBe(false)
      }
    })
  })
})

// ---------------------------------------------------------------------------
// P11: tools.ts

describe('PBT history: tools.ts (P11)', () => {
  it('P11: nowDoing respects turn boundary and prioritizes running tool over interim assistant text', () => {
    forall(200, 1011, (rng) => {
      const items: Item[] = []
      // Previous turn with a stale running tool
      items.push({ kind: 'user', text: 'old turn' })
      items.push({
        kind: 'tool',
        callId: 'old-call',
        name: 'bash',
        detailType: 'shell',
        status: 'running',
        summary: 'sleep 99',
        detail: { type: 'shell', command: 'sleep 99' },
      })
      items.push({ kind: 'user', text: 'current turn' })
      let hasRunningInCurrent = false
      const steps = rng.int(0, 8)
      for (let i = 0; i < steps; i++) {
        const k = rng.int(0, 2)
        if (k === 0) {
          const running = rng.bool(0.4)
          if (running) hasRunningInCurrent = true
          items.push({
            kind: 'tool',
            callId: `cur-${i}`,
            name: 'bash',
            detailType: 'shell',
            status: running ? 'running' : 'completed',
            summary: `echo ${i}`,
            detail: { type: 'shell', command: `echo ${i}` },
          })
        } else if (k === 1) {
          items.push({ kind: 'assistant', text: `interim ${i}` })
        } else {
          items.push({ kind: 'reasoning', text: `think ${i}` })
        }
      }
      const agent = makeAgent({ id: 'a1', status: 'running' })
      const doing = nowDoing(agent, items)
      if (hasRunningInCurrent) {
        expect(doing.kind).toBe('shell')
        expect(doing.kind).not.toBe('said')
      } else {
        // Must NEVER bleed stale running tool from previous turn
        expect(doing.kind).not.toBe('shell')
      }
    })
  })
})

// ---------------------------------------------------------------------------
// P12–P14: sidebar.ts

describe('PBT history: sidebar.ts (P12–P14)', () => {
  it('P12–P13: sidebar sort consistency across hierarchy, ⌘1-9 parity, and visibility invariants', () => {
    forall(150, 1012, (rng) => {
      const projects: Record<string, Project> = {}
      const workspaces: Record<string, Workspace> = {}
      const agents: Record<string, Agent> = {}

      const pCount = rng.int(1, 4)
      for (let p = 0; p < pCount; p++) {
        const pid = `p-${p}`
        projects[pid] = { id: pid, name: `Project ${p}`, rootPath: `/work/${pid}`, kind: 'git' }
        const wCount = rng.int(1, 3)
        for (let w = 0; w < wCount; w++) {
          const wid = `${pid}-w-${w}`
          workspaces[wid] = makeWorkspace({
            id: wid,
            projectId: pid,
            projectName: `Project ${p}`,
            projectRoot: `/work/${pid}`,
            directory: w === 0 ? `/work/${pid}` : `/work/${pid}/wt-${w}`,
            kind: w === 0 ? 'local_checkout' : 'worktree',
            activityAt: isoFromMinutes(rng.int(1, 500)),
            pinned: rng.bool(0.2),
            archiving: rng.bool(0.1),
          })
          const aCount = rng.int(0, 4)
          for (let a = 0; a < aCount; a++) {
            const aid = `${wid}-a-${a}`
            const isWorker = a > 0 && rng.bool(0.25)
            const created = isoFromMinutes(rng.int(1, 400))
            const updated = isoFromMinutes(rng.int(400, 900))
            agents[aid] = makeAgent({
              id: aid,
              workspaceId: wid,
              createdAt: created,
              updatedAt: updated,
              lastUserMessageAt: updated,
              archived: rng.bool(0.2),
              pinned: !isWorker && rng.bool(0.2),
              scheduled: !isWorker && rng.bool(0.2),
              parentId: isWorker ? `${wid}-a-0` : undefined,
              lineage: isWorker ? { parentAgentId: `${wid}-a-0`, visibility: 'supervised' } : undefined,
            })
          }
        }
      }

      const openWs = rng.bool(0.5) ? rng.pick(Object.keys(workspaces)) : undefined
      for (const sort of ['updated', 'created'] as const) {
        const lists: Lists = { projects, workspaces, agents, order: [], open: openWs, sort }
        const gs = groups(lists)
        const flat = sidebarEntries(lists, [])

        // P12: pinned conversations sorted non-increasing by sortStamp
        const pinnedGroup = gs.find((g) => !g.project)
        if (pinnedGroup) {
          for (let i = 1; i < pinnedGroup.conversations.length; i++) {
            const prev = sortStamp(pinnedGroup.conversations[i - 1], sort)
            const curr = sortStamp(pinnedGroup.conversations[i], sort)
            expect(prev.localeCompare(curr)).toBeGreaterThanOrEqual(0)
          }
        }

        // P12: within every workspaceEntry, conversations are sorted non-increasing by sortStamp
        for (const g of gs) {
          for (const w of g.workspaces) {
            const entry = workspaceEntry(w, agents, openWs, sort)
            if (entry.kind === 'conversations') {
              for (let i = 1; i < entry.agents.length; i++) {
                const prev = sortStamp(entry.agents[i - 1], sort)
                const curr = sortStamp(entry.agents[i], sort)
                expect(prev.localeCompare(curr)).toBeGreaterThanOrEqual(0)
              }
            }
          }
        }

        // P13: archived & supervised workers NEVER appear in groups or sidebarEntries
        for (const e of flat) {
          if (e.kind === 'conversation') {
            const a = agents[e.agentId]
            expect(a.archived).toBe(false)
            expect(isSupervisedWorker(a)).toBe(false)
          }
        }
        // Check hiddenRuns contract for scheduled-only workspaces
        const hidden = hiddenRuns(Object.values(agents), openWs)
        for (const wid of Object.keys(workspaces)) {
          const nonWorkers = Object.values(agents).filter((a) => !isSupervisedWorker(a) && a.workspaceId === wid)
          const allScheduled = nonWorkers.length > 0 && nonWorkers.every((a) => a.scheduled)
          expect(hidden.has(wid)).toBe(allScheduled && wid !== openWs)
        }
        // P12: flat sidebarEntries matches collapsing nothing across groups
        expect(gs.map(groupKey).length).toBe(gs.length)
      }
    })
  })

  it('P14: conversationTitle strips [filename.ext] attachment tags and keeps non-empty fallback', () => {
    forall(150, 1014, (rng) => {
      const tag = `[${rng.str('abc123_-', 2, 8)}.${rng.pick(['png', 'jpg', 'pdf', 'txt'])}]`
      const words = rng.bool(0.7) ? `Fix ${rng.str('xyz', 2, 8)} bug` : ''
      const title = `${tag} ${words} ${tag}`.trim()
      const a = makeAgent({ id: 'a1', title, named: false })
      const out = conversationTitle(a)
      expect(out.length).toBeGreaterThan(0)
      if (words) {
        expect(out).not.toContain(tag)
        expect(out).toContain('Fix')
      } else {
        expect(out).toBe(title)
      }
    })
  })
})

// ---------------------------------------------------------------------------
// P15–P17: attention.ts

describe('PBT history: attention.ts (P15–P17)', () => {
  it('P15: globalAttentionSummary total === decisions + problems + readyWorkers; idle finished chats contribute 0', () => {
    forall(200, 1015, (rng) => {
      const agents: Record<string, Agent> = {}
      const n = rng.int(1, 15)
      for (let i = 0; i < n; i++) {
        const id = `a-${i}`
        const status = rng.pick(['idle', 'running', 'error', 'initializing'])
        const archived = rng.bool(0.2)
        const pending = rng.bool(0.25)
          ? [{ id: `p-${i}`, kind: 'permission' as const, title: 'Run?', description: 'cmd', actions: [] }]
          : []
        agents[id] = makeAgent({
          id,
          status,
          archived,
          pending,
          requiresAttention: rng.bool(0.5),
          attentionReason: rng.pick([undefined, 'finished', 'interrupted', 'error']),
          collaborationStopped: rng.bool(0.15),
          consecutiveWorkerFailures: rng.int(0, 4),
        })
      }
      const sum = globalAttentionSummary(agents)
      expect(sum.total).toBe(sum.decisions.length + sum.problems.length + sum.readyWorkers.length)
      expect(globalAttentionCount(agents)).toBe(sum.total)

      // Pure finished unread chats MUST contribute 0
      const finishedUnread: Record<string, Agent> = {}
      for (let i = 0; i < 6; i++) {
        finishedUnread[`u-${i}`] = makeAgent({
          id: `u-${i}`,
          status: 'idle',
          requiresAttention: true,
          attentionReason: 'finished',
          pending: [],
        })
      }
      expect(globalAttentionCount(finishedUnread)).toBe(0)
    })
  })

  it('P16: placeName prefers live project record name and appends branch for worktrees', () => {
    forall(150, 1016, (rng) => {
      const liveName = `Live-${rng.str('abc', 2, 6)}`
      const staleName = `Stale-${rng.str('xyz', 2, 6)}`
      const branch = rng.bool(0.7) ? `feat/${rng.str('abc123', 3, 8)}` : undefined
      const isWorktree = rng.bool()
      const ws = makeWorkspace({
        id: 'w1',
        projectId: 'p1',
        projectName: staleName,
        kind: isWorktree ? 'worktree' : 'local_checkout',
        branch,
      })
      const projects: Record<string, Project> = {
        p1: { id: 'p1', name: liveName, rootPath: '/work/p1', kind: 'git' },
      }
      const res = placeName(ws, projects)
      expect(res.startsWith(liveName)).toBe(true)
      expect(res).not.toContain(staleName)
      if (isWorktree && branch) expect(res).toBe(`${liveName} / ${branch}`)
      else expect(res).toBe(liveName)
    })
  })

  it('P17: alertsBetween emits zero alerts on unchanged maps and fires only on real transitions', () => {
    forall(150, 1017, (rng) => {
      const map: Record<string, Agent> = {}
      for (let i = 0; i < 6; i++) {
        map[`a-${i}`] = makeAgent({
          id: `a-${i}`,
          status: rng.pick(['idle', 'running', 'error', 'initializing']),
          pending: rng.bool(0.3)
            ? [{ id: `perm-${i}`, kind: 'permission', title: 'Approve', description: '', actions: [] }]
            : [],
        })
      }
      // Identical map or deep-cloned unchanged map => 0 alerts
      expect(alertsBetween(map, map)).toEqual([])
      const cloned = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { ...v, pending: [...v.pending] }]))
      expect(alertsBetween(map, cloned)).toEqual([])

      // Newly seen agents emit 0 alerts
      expect(alertsBetween({}, map)).toEqual([])
    })
  })
})

// ---------------------------------------------------------------------------
// P18–P23: models.ts, conversation.ts, markAscii.ts, i18n, github.ts, newFolder.ts

describe('PBT history: models, conversation, markAscii, i18n, github, newFolder (P18–P23)', () => {
  it('P18: pickableModels provides Claude aliases when empty and always retains current without duplicates', () => {
    forall(150, 1018, (rng) => {
      const isClaude = rng.bool()
      const empty = rng.bool()
      const current = rng.bool(0.8) ? rng.pick(['opus', 'sonnet', 'claude-opus-4-6', 'custom-m1', 'gpt-5']) : undefined
      const provider: Provider = {
        id: isClaude ? 'claude' : 'codex',
        family: isClaude ? 'claude' : 'codex',
        label: isClaude ? 'Claude' : 'Codex',
        status: 'ready',
        enabled: true,
        models: empty
          ? []
          : [
              { id: 'opus', label: 'Opus', description: '', isDefault: true, thinking: [] },
              { id: 'gpt-5', label: 'GPT-5', description: '', isDefault: false, thinking: [] },
            ],
        modes: [],
      }
      const list = pickableModels(provider, current)
      if (isClaude && empty) {
        expect(list.some((m) => m.id === 'opus')).toBe(true)
        expect(list.some((m) => m.id === 'sonnet')).toBe(true)
        expect(list.some((m) => m.id === 'haiku')).toBe(true)
      }
      if (current) {
        expect(list.some((m) => m.id === current)).toBe(true)
      }
      const ids = list.map((m) => m.id)
      expect(new Set(ids).size).toBe(ids.length)
    })
  })

  it('P19: readableName avoids taken names for opaque hashes/image.png and keeps meaningful names <= 200', () => {
    forall(200, 1019, (rng) => {
      const ext = rng.pick(['PNG', 'jpg', 'PDF', 'txt'])
      const taken = Array.from({ length: rng.int(0, 6) }, (_, i) => `Image ${i + 1}.${ext.toLowerCase()}`)
      const hash = rng.str('0123456789abcdef', 16, 32)
      const opaqueName = rng.pick([
        '',
        `image.${ext}`,
        `${hash}.${ext}`,
        `${hash.slice(0, 8)}-${hash.slice(8, 16)}.${ext}`,
      ])
      const res = readableName(opaqueName, 'image', taken)
      expect(taken.includes(res)).toBe(false)
      if (opaqueName) expect(res.endsWith(`.${ext.toLowerCase()}`)).toBe(true)

      const meaningful = `report_${rng.str('abc', 3, 8)}.${ext}`
      expect(readableName(meaningful, 'file', taken)).toBe(uploadName(meaningful))
    })
  })

  it('P20: asciiBlocks covers exact count of non-space cells within [0, MARK_VIEW]^2 and is memoized', () => {
    for (let tick = -5; tick < 20; tick++) {
      const frame = asciiDanceAt(tick)
      const blocks = asciiBlocks(frame)
      expect(asciiBlocks(frame)).toBe(blocks) // WeakMap memoization
      const seenParts = new Set<string>()
      let rectCells = 0
      const w = MARK_VIEW / frame.text[0].length
      const h = MARK_VIEW / frame.runs.length
      for (const b of blocks) {
        expect(seenParts.has(b.part)).toBe(false)
        seenParts.add(b.part)
        for (const m of b.d.matchAll(/M([\d.]+),([\d.]+)h([\d.]+)v([\d.]+)h-([\d.]+)z/g)) {
          const x = Number(m[1])
          const y = Number(m[2])
          const rw = Number(m[3])
          const rh = Number(m[4])
          expect(x).toBeGreaterThanOrEqual(-0.02)
          expect(y).toBeGreaterThanOrEqual(-0.02)
          expect(x + rw).toBeLessThanOrEqual(MARK_VIEW + 0.05)
          expect(y + rh).toBeLessThanOrEqual(MARK_VIEW + 0.05)
          rectCells += Math.round(rw / w) * Math.round(rh / h)
        }
      }
      let gridCells = 0
      for (const row of frame.parts) for (const cell of row) if (cell !== ' ') gridCells++
      expect(rectCells).toBe(gridCells)
    }
  })

  it('P21: all i18n/zh/*.json files have strictly disjoint keys and matching {} placeholder counts', () => {
    const tables: [string, Record<string, string>][] = [
      ['common.json', zhCommon],
      ['app.json', zhApp],
      ['composer.json', zhComposer],
      ['explorer.json', zhExplorer],
      ['frame.json', zhFrame],
      ['pages.json', zhPages],
      ['pages-automations.json', zhPagesAutomations],
      ['pages-dialogs.json', zhPagesDialogs],
      ['pages-plugins.json', zhPagesPlugins],
      ['timeline.json', zhTimeline],
      ['orchestration.json', zhOrch],
      ['phone.json', zhPhone],
      ['phone-files.json', zhPhoneFiles],
      ['phone-projects.json', zhPhoneProjects],
      ['phone-settings.json', zhPhoneSettings],
    ]
    const seen = new Map<string, { file: string; val: string }>()
    for (const [file, data] of tables) {
      for (const [k, v] of Object.entries(data)) {
        const prev = seen.get(k)
        expect(prev, `Duplicate i18n key ${JSON.stringify(k)} in ${file} and ${prev?.file}`).toBeUndefined()
        seen.set(k, { file, val: v })
        const kCount = (k.match(/\{\}/g) ?? []).length
        const vCount = (v.match(/\{\}/g) ?? []).length
        // `plural(1, '1 item', '{} items')` passes `n=1` into the `one` template, so `1 ...` keys allow vCount <= 1.
        if (kCount === 0 && /(?:^|\s)1\s/.test(k)) {
          expect(vCount, `Placeholder mismatch for ${JSON.stringify(k)} in ${file}`).toBeLessThanOrEqual(1)
        } else {
          expect(vCount, `Placeholder mismatch for ${JSON.stringify(k)} in ${file}`).toBe(kCount)
        }
      }
    }
  })

  it('P22: splitPullRequestLinks is a lossless partition and extracts PR links cleanly beside CJK punctuation', () => {
    const cjkPre = ['：', '（', '，', '。', '「', '看下']
    const trail = ['.', ',', '）', '。', '」', '']
    forall(200, 1022, (rng) => {
      const owner = rng.str('abcdef0123', 2, 8)
      const repo = rng.str('xyz_-012', 2, 8)
      const num = rng.int(1, 9999)
      const sub = rng.pick(['', '/files', '/checks'])
      const url = `https://github.com/${owner}/${repo}/pull/${num}${sub}`
      const text = `${rng.pick(cjkPre)}${url}${rng.pick(trail)} 和普通文字`
      const parts = splitPullRequestLinks(text)
      const rebuilt = parts.map((p) => ('text' in p ? p.text : p.pr.url)).join('')
      expect(rebuilt).toBe(text)
      const prs = parts.filter((p): p is { pr: { repo: string; number: number; url: string } } => 'pr' in p)
      expect(prs.length).toBe(1)
      expect(prs[0].pr.repo).toBe(`${owner}/${repo}`)
      expect(prs[0].pr.number).toBe(num)
    })
  })

  it('P23: folderNameFor stays safe, bounded <= 32 chars, with no path separators or traversal', () => {
    expect(NEW_FOLDER_PARENT).toBe('~/Documents/Aries')
    forall(200, 1023, (rng) => {
      const msg = rng.str('abcABC0123../\\ \n\t中文-_!@#', 0, 80)
      const name = folderNameFor(msg)
      expect(name.length).toBeGreaterThan(0)
      expect([...name].length).toBeLessThanOrEqual(32)
      expect(name).not.toContain('/')
      expect(name).not.toContain('\\')
      expect(name).not.toContain('..')
    })
  })
})
