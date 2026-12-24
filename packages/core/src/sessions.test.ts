import { describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { emptySession, type Session } from './session'
import { listsOf } from './sessions'

const sessionLike = () => ({ store: createStore(() => emptySession()) }) as unknown as Session

describe('listsOf', () => {
  it('keeps the same object until a list changes, and the entries of the computers it did not change on', () => {
    const [a, b] = [sessionLike(), sessionLike()]
    const read = listsOf({ a, b })
    const first = read.get()
    expect(Object.keys(first)).toEqual(['a', 'b'])
    // The connection or a timeline is not a list.
    a.store.setState({ loaded: true, timelines: {} })
    expect(read.get()).toBe(first)
    a.store.setState({ agents: {} })
    const second = read.get()
    expect(second).not.toBe(first)
    expect(second.a).not.toBe(first.a)
    expect(second.b).toBe(first.b)
  })

  it('gives the same empty object with no computer', () => {
    const read = listsOf({})
    expect(read.get()).toBe(read.get())
  })

  it('tells of a change on any of them, until left', () => {
    const [a, b] = [sessionLike(), sessionLike()]
    const changed = vi.fn()
    const off = listsOf({ a, b }).subscribe(changed)
    b.store.setState({ projects: {} })
    expect(changed).toHaveBeenCalledTimes(1)
    off()
    a.store.setState({ projects: {} })
    expect(changed).toHaveBeenCalledTimes(1)
  })
})
