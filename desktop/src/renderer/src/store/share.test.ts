import { afterEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { bindSharedStore, changeOf, type Message, withChange } from './share'

describe('what one window tells the others', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is a record’s entries that changed, not the rest of it', () => {
    const image = { name: 'a.png' }
    const before = { a: 'hello', b: 'there', c: image }
    expect(changeOf(before, before)).toBeNull()
    expect(changeOf(before, { ...before })).toBeNull()
    expect(changeOf(before, { a: 'hello!', c: image, d: 'new' })).toEqual({
      set: { a: 'hello!', d: 'new' },
      gone: ['b'],
    })
  })

  it('is the whole of anything else', () => {
    expect(changeOf(['a'], ['a', 'b'])).toEqual({ value: ['a', 'b'] })
    expect(changeOf(undefined, 'dark')).toEqual({ value: 'dark' })
    expect(changeOf({ provider: 'claude' }, null)).toEqual({ value: null })
  })

  it('leaves out what is the window’s own', () => {
    const own = (id: string) => id === 'new'
    expect(changeOf({ new: 'a' }, { new: 'ab' }, own)).toBeNull()
    expect(changeOf({ new: 'a', x: '1' }, { x: '2' }, own)).toEqual({ set: { x: '2' }, gone: [] })
  })

  it('lands on what the other window has, keeping what is its own', () => {
    const there = { new: 'its own', a: 'hello', b: 'there' }
    expect(withChange(there, { set: { a: 'hello!' }, gone: ['b'] })).toEqual({ new: 'its own', a: 'hello!' })
    expect(withChange(undefined, { set: { a: '1' }, gone: [] })).toEqual({ a: '1' })
    expect(withChange(['a'], { value: ['b'] })).toEqual(['b'])
  })

  it('debounces draft broadcasts across rapid keystrokes and skips unrelated state changes', () => {
    vi.useFakeTimers()
    const store = create<{ drafts: Record<string, string>; ticks: number }>(() => ({ drafts: {}, ticks: 0 }))
    const sent: Message[] = []
    const binding = bindSharedStore(
      'app',
      store,
      { postMessage: (msg) => sent.push(msg) },
      { keys: ['drafts'], own: (id) => id === 'new', debounceMs: 250 },
    )

    store.setState({ ticks: 1 })
    store.setState({ ticks: 2 })
    vi.advanceTimersByTime(500)
    expect(sent).toHaveLength(0)

    for (const ch of ['h', 'he', 'hel', 'hell', 'hello']) {
      store.setState((s) => ({ drafts: { ...s.drafts, a1: ch } }))
      vi.advanceTimersByTime(50)
    }
    expect(sent).toHaveLength(0)

    vi.advanceTimersByTime(250)
    expect(sent).toEqual([
      {
        type: 'change',
        store: 'app',
        key: 'drafts',
        change: { set: { a1: 'hello' }, gone: [] },
      },
    ])

    binding.apply('drafts', { set: { a2: 'remote' }, gone: [] })
    vi.advanceTimersByTime(500)
    expect(store.getState().drafts).toEqual({ a1: 'hello', a2: 'remote' })
    expect(sent).toHaveLength(1)

    binding.dispose()
  })
})
