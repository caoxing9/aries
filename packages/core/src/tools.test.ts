import { describe, expect, it } from 'vitest'
import type { Agent } from './model'
import type { Item } from './timeline'
import { nowDoing, toolVerb, turnBegan } from './tools'

const agent = (overrides: Partial<Agent> = {}): Agent => ({
  id: 'a1',
  title: 'Agent',
  provider: 'antigravity',
  status: 'running',
  cwd: '/w',
  modes: [],
  createdAt: '',
  updatedAt: '',
  requiresAttention: false,
  archived: false,
  pinned: false,
  pending: [],
  lastUserMessageAt: '',
  ...overrides,
})

const shell = (callId: string, command: string, status: string): Extract<Item, { kind: 'tool' }> => ({
  kind: 'tool',
  callId,
  name: command,
  detailType: 'shell',
  status,
  summary: command,
  detail: { type: 'shell', command },
})

describe('nowDoing', () => {
  it('prefers a still-running tool in the current turn over a subsequent interim assistant message', () => {
    const items: Item[] = [
      { kind: 'user', text: 'open PR and merge when CI passes', at: '2026-12-02T03:10:07Z' },
      { kind: 'reasoning', text: 'Starting a background CI watch.' },
      shell('c1', 'gh pr checks 194 --watch --fail-fast --interval 20', 'running'),
      { kind: 'assistant', text: 'CI started, monitoring in the background.' },
    ]
    expect(nowDoing(agent(), items)).toEqual({
      kind: 'shell',
      word: 'Run',
      detail: 'gh pr checks 194 --watch --fail-fast --interval 20',
    })
  })

  it('shows Writing a reply once all tools in the turn have finished', () => {
    const items: Item[] = [
      { kind: 'user', text: 'open PR' },
      shell('c1', 'gh pr checks 194 --watch', 'completed'),
      { kind: 'assistant', text: 'Merged PR #194.' },
    ]
    expect(nowDoing(agent(), items)).toEqual({
      kind: 'said',
      word: 'Writing a reply',
      detail: '',
    })
  })

  it('stops scanning at the latest user message (e.g. after steering)', () => {
    const items: Item[] = [
      { kind: 'user', text: 'first' },
      shell('c1', 'gh pr checks 194 --watch', 'running'),
      { kind: 'user', text: 'actually check logs' },
      { kind: 'reasoning', text: 'Checking logs.' },
    ]
    expect(nowDoing(agent(), items)).toEqual({
      kind: 'thinking',
      word: 'Thinking',
      detail: '',
    })
  })

  it('does not append "writing it…" for unknown tool calls without a summary', () => {
    const items: Item[] = [
      { kind: 'user', text: 'remind me' },
      {
        kind: 'tool',
        callId: 's1',
        name: 'Run schedule',
        detailType: 'unknown',
        status: 'running',
        summary: '',
        detail: { type: 'unknown', input: { DurationSeconds: 60 } },
      },
    ]
    expect(nowDoing(agent(), items)).toEqual({
      kind: 'unknown',
      word: 'Run schedule',
      detail: '',
    })
  })

  it('still shows "writing it…" for streaming shell calls before their command arrives', () => {
    const items: Item[] = [{ kind: 'user', text: 'run test' }, shell('c1', '', 'running')]
    expect(nowDoing(agent(), items)).toEqual({
      kind: 'shell',
      word: 'Run',
      detail: 'writing it…',
    })
  })

  it('shows pending permissions or questions first', () => {
    const waiting = agent({
      pending: [{ id: 'p1', kind: 'question', title: 'Choose mode', description: '', input: {}, actions: [] }],
    })
    expect(nowDoing(waiting, [shell('c1', 'npm test', 'running')])).toEqual({
      kind: '',
      word: 'Waiting for your answer',
      detail: 'Choose mode',
    })
  })
})

describe('toolVerb and turnBegan', () => {
  it('names common tools and reads the latest human user timestamp', () => {
    expect(toolVerb('shell', 'Bash')).toBe('Run')
    expect(turnBegan([{ kind: 'user', text: 'hi', at: '2026-12-02T03:10:07Z' }])).toBe(
      Date.parse('2026-12-02T03:10:07Z'),
    )
  })

  it('ignores orchestration callback deliveries so the live clock does not reset mid-turn', () => {
    const promptAt = '2026-12-02T03:10:00Z'
    const deliveryAt = '2026-12-02T03:11:15Z'
    const items: Item[] = [
      { kind: 'user', text: 'delegate review', at: promptAt },
      { kind: 'assistant', text: 'Dispatching reviewer...', at: '2026-12-02T03:10:05Z' },
      { kind: 'user', source: 'orchestration', text: 'Worker finished', at: deliveryAt },
      { kind: 'reasoning', text: 'Synthesizing...' },
    ]
    expect(turnBegan(items)).toBe(Date.parse(promptAt))
  })

  it('falls back to the earliest timestamp when the loaded page starts mid-turn', () => {
    const items: Item[] = [
      { kind: 'reasoning', text: 'Still analyzing...' },
      { kind: 'assistant', text: 'Halfway done.', at: '2026-12-02T03:12:00Z' },
      { ...shell('c1', 'npm test', 'running'), at: '2026-12-02T03:12:10Z' },
    ]
    expect(turnBegan(items)).toBe(Date.parse('2026-12-02T03:12:00Z'))
  })
})
