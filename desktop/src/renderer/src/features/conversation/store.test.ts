// The slash list is asked for each time it opens, so a skill put in since shows.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { client } from '@/store/app'
import { commandsKey, loadCommands, useConversation } from './store'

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
