import { describe, expect, it } from 'vitest'
import {
  actionRecipientOf,
  emberGreeting,
  extractProposedTodoId,
  formatMonthHeading,
  formatShortDate,
  groupCompletedByMonth,
  horizonBucketFor,
  isAriesTodoProposeTool,
  outgoingPreviewOf,
  parseInputDate,
  pathWithinRoot,
  targetTimestampForBucket,
} from './lib'
import type { TodoItem } from './types'

const DAY = 24 * 60 * 60 * 1000

function stubItem(partial: Partial<TodoItem>): TodoItem {
  return {
    schemaVersion: 1,
    id: 'td_1',
    title: '删掉旧鉴权兼容代码',
    summary: 'PR #412',
    status: 'due',
    kind: 'pr_compat',
    origin: { source: 'agent', label: 'Review PR #412' },
    schedule: { quietHours: true, deferCount: 0 },
    check: { kind: 'none' },
    action: { kind: 'none' },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...partial,
  }
}

describe('todos/lib', () => {
  it('buckets scheduled timestamps logarithmically from days to multi-year', () => {
    const now = new Date(2026, 11, 16, 10, 0, 0).getTime() // 2026-12-16
    expect(horizonBucketFor(now + 2 * DAY, now)).toBe('this_week')
    expect(horizonBucketFor(now + 10 * DAY, now)).toBe('next_week')
    expect(horizonBucketFor(now + 30 * DAY, now)).toBe('next_month')
    expect(horizonBucketFor(now + 95 * DAY, now)).toBe('next_quarter')
    expect(horizonBucketFor(now + 190 * DAY, now)).toBe('half_year')
    expect(horizonBucketFor(now + 400 * DAY, now)).toBe('next_year')
    expect(horizonBucketFor(now + 800 * DAY, now)).toBe('next_year')
  })

  it('drops onto a bucket landing on a weekday at 10:00', () => {
    const now = new Date(2026, 11, 16, 10, 0, 0).getTime()
    for (const key of ['this_week', 'next_week', 'next_month', 'next_quarter', 'half_year', 'next_year'] as const) {
      const ts = targetTimestampForBucket(key, now)
      const d = new Date(ts)
      expect(d.getDay()).not.toBe(0)
      expect(d.getDay()).not.toBe(6)
      expect(d.getHours()).toBe(10)
    }
  })

  it('formats short dates for current year and far-future years', () => {
    const now = new Date(2026, 11, 16, 10, 0, 0).getTime()
    expect(formatShortDate(new Date(2026, 11, 22, 10, 0, 0).getTime(), now)).toBe('12/22')
    expect(formatShortDate(new Date(2028, 2, 1, 10, 0, 0).getTime(), now)).toBe('2028/03')
  })

  it('groups completed items by month descending and counts auto-resolved', () => {
    const dec = new Date(2026, 11, 10, 10, 0, 0).getTime()
    const nov = new Date(2026, 10, 5, 10, 0, 0).getTime()
    const prevYear = new Date(2025, 9, 1, 10, 0, 0).getTime()
    const chapters = groupCompletedByMonth(
      [
        stubItem({ id: 'a', status: 'auto_resolved', completedAt: dec }),
        stubItem({ id: 'b', status: 'done', completedAt: dec - 1000 }),
        stubItem({ id: 'c', status: 'done', completedAt: nov }),
        stubItem({ id: 'd', status: 'auto_resolved', completedAt: prevYear }),
      ],
      2026,
    )
    expect(chapters.map((c) => c.monthKey)).toEqual(['2026-12', '2026-11', '2025-10'])
    expect(chapters[0].autoCount).toBe(1)
    expect(chapters[0].heading).toBe('12 月')
    expect(chapters[2].heading).toBe('2025 年 10 月')
    expect(formatMonthHeading('2026-08', 2026)).toBe('8 月')
  })

  it('parses YYYY-MM-DD date input safely', () => {
    const ts = parseInputDate('2027-06-15')
    expect(ts).not.toBeNull()
    const d = new Date(ts!)
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2027, 6, 15])
    expect(parseInputDate('bad')).toBeNull()
  })

  it('produces concise greetings without jargon', () => {
    expect(emberGreeting(0, 0, 2)).toContain('2')
    expect(emberGreeting(1, 0, 0)).toContain('最后 1 件')
    expect(emberGreeting(3, 1, 0)).toContain('3 件')
  })

  it('extracts proposed todo id from both plain string and structured Codex MCP outputs', () => {
    expect(extractProposedTodoId('Proposed follow-up [td_abc12345]: "Clean compat"')).toBe('td_abc12345')
    expect(
      extractProposedTodoId({
        content: [{ type: 'text', text: 'Proposed follow-up [td_codex99]: "Clean compat"' }],
      }),
    ).toBe('td_codex99')
    expect(extractProposedTodoId({ isError: true, content: [{ type: 'text', text: 'Failed' }] })).toBeNull()
  })

  it('matches only exact host-managed Aries todo_propose tool names', () => {
    expect(isAriesTodoProposeTool('mcp__aries_todo__todo_propose')).toBe(true)
    expect(isAriesTodoProposeTool('mcp__plugin_aries-todo_aries_todo__todo_propose')).toBe(true)
    expect(isAriesTodoProposeTool('aries_todo/todo_propose')).toBe(true)
    expect(isAriesTodoProposeTool('other_server__todo_propose')).toBe(false)
    expect(isAriesTodoProposeTool('todo_propose')).toBe(false)
  })

  it('builds exact outgoing preview from action params rather than display name', () => {
    const item = stubItem({
      who: { name: 'Display Name', handle: 'display-handle' },
      ref: { kind: 'pr', number: 412, url: 'https://github.com/acme/app/pull/412' },
      action: {
        kind: 'plugin_action',
        pluginId: 'github-pr-watch',
        actionId: 'remind-pr-author',
        label: '提醒某人',
        params: { author: 'real-author', url: 'https://github.com/acme/app/pull/412' },
        draftText: '麻烦看下兼容代码',
        requiresConfirm: true,
      },
    })
    expect(actionRecipientOf(item)).toBe('real-author')
    const preview = outgoingPreviewOf(item)
    expect(preview).toEqual({
      channel: '飞书',
      recipient: 'real-author',
      text: '麻烦看下兼容代码\nhttps://github.com/acme/app/pull/412',
    })
  })

  it('matches cwd against project rootPath on segment boundaries only', () => {
    expect(pathWithinRoot('/Users/a/repo', '/Users/a/repo')).toBe(true)
    expect(pathWithinRoot('/Users/a/repo/sub', '/Users/a/repo')).toBe(true)
    expect(pathWithinRoot('/Users/a/repo-2', '/Users/a/repo')).toBe(false)
  })
})
