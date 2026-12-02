// The slash list is asked for each time it opens, so a skill put in since shows.
import { describe, expect, it, vi } from 'vitest'
import type { Session } from '@aries/core/session'

vi.mock('@/lib/i18n', () => ({ t: (s: string) => s, tf: (s: string) => s }))
vi.mock('@/lib/notice', () => ({ notify: () => {} }))
vi.mock('@/lib/pictures', () => ({ keepPictures: () => {} }))

const { bindSession, loadCommands, useChat } = await import('./store')

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void }

/** A session whose questions wait until the test answers them. */
function held() {
  const answers: Answer[] = []
  const request = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })))
  bindSession({
    client: { request },
    onServiceEvent: () => () => {},
    store: { subscribe: () => () => {} },
  } as unknown as Session)
  return { request, answers }
}

const compact = { name: 'compact', description: 'Summarize', hint: '', skill: false }
const tidy = { name: 'tidy', description: 'Tidy up', hint: '', skill: true }
const listed = (agentId: string) => useChat.getState().commands[agentId]

describe('loadCommands', () => {
  it('asks again each time, one question at a time, the list known shown meanwhile', async () => {
    const { request, answers } = held()
    loadCommands('a1')
    expect(listed('a1')).toBe('loading')
    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(1)
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed('a1')).toEqual([compact]))

    loadCommands('a1')
    expect(request).toHaveBeenCalledTimes(2)
    expect(listed('a1')).toEqual([compact])
    answers[1].resolve({
      commands: [
        { name: 'compact', description: 'Summarize' },
        { name: 'tidy', description: 'Tidy up', kind: 'skill' },
      ],
    })
    await vi.waitFor(() => expect(listed('a1')).toEqual([compact, tidy]))
  })

  it('keeps the list known when the asking fails', async () => {
    const { answers } = held()
    loadCommands('a2')
    answers[0].resolve({ commands: [{ name: 'compact', description: 'Summarize' }] })
    await vi.waitFor(() => expect(listed('a2')).toEqual([compact]))
    loadCommands('a2')
    answers[1].reject(new Error('timed out'))
    await new Promise((done) => setTimeout(done, 0))
    expect(listed('a2')).toEqual([compact])
  })
})
