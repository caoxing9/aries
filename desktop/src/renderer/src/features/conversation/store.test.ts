// The slash list is asked for each time it opens, so a skill put in since shows.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { client } from '@/store/app'
import {
  capRecord,
  commandsKey,
  loadCommands,
  mergeSubTimelineItems,
  pruneSentCache,
  type Sent,
  useConversation,
} from './store'
import type { Item } from '@aries/core/timeline'

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void }

/** `client.request` held: each question waits until the test answers it. */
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
})
