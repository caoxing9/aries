import { afterEach, describe, expect, it, vi } from 'vitest'
import { client } from '@/store/app'
import { _resetTodoSoundForTest, isTodoSoundEnabled, playTodoSound, setTodoSoundEnabled } from './sound'
import { loadTodos, reconcileTodoItems, scheduleTodoReload, useTodos } from './store'
import type { TodoItem } from './types'

function stubItem(partial: Partial<TodoItem>): TodoItem {
  return {
    schemaVersion: 1,
    revision: 1,
    id: 'td_1',
    title: 'Clean compat flag',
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

describe('todos/store', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    useTodos.setState({ enabled: false, items: [], loaded: false, loading: false })
  })

  it('preserves unchanged TodoItem object references across refreshes', () => {
    const a = stubItem({ id: 'a', revision: 2, updatedAt: 100 })
    const b = stubItem({ id: 'b', revision: 1, updatedAt: 200 })
    const prev = [a, b]

    // Identical data returns the exact same array and item references.
    const same = reconcileTodoItems(prev, [
      stubItem({ id: 'a', revision: 2, updatedAt: 100 }),
      stubItem({ id: 'b', revision: 1, updatedAt: 200 }),
    ])
    expect(same).toBe(prev)
    expect(same[0]).toBe(a)
    expect(same[1]).toBe(b)

    // Updating one item replaces only that item, keeping the other reference stable.
    const next = reconcileTodoItems(prev, [
      stubItem({ id: 'a', revision: 2, updatedAt: 100 }),
      stubItem({ id: 'b', revision: 2, updatedAt: 300, title: 'Updated' }),
    ])
    expect(next).not.toBe(prev)
    expect(next[0]).toBe(a)
    expect(next[1]).not.toBe(b)
    expect(next[1].title).toBe('Updated')
  })

  it('keeps background loadTodos quiet once initial load has completed', async () => {
    const item = stubItem({ id: 'a' })
    let resolveReq!: (v: unknown) => void
    vi.spyOn(client, 'request').mockImplementation(() => new Promise((resolve) => (resolveReq = resolve)) as never)

    const p1 = loadTodos()
    expect(useTodos.getState().loading).toBe(true)
    resolveReq({ enabled: true, items: [item] })
    await p1
    expect(useTodos.getState().loaded).toBe(true)
    expect(useTodos.getState().loading).toBe(false)

    // Subsequent background refresh must not flip loading back to true.
    const p2 = loadTodos()
    expect(useTodos.getState().loading).toBe(false)
    resolveReq({ enabled: true, items: [stubItem({ id: 'a' })] })
    await p2
    expect(useTodos.getState().items[0]).toBe(item)
  })

  it('coalesces bursts of todo_update events into a single todo/list RPC', async () => {
    vi.useFakeTimers()
    const request = vi.spyOn(client, 'request').mockResolvedValue({ enabled: true, items: [] } as never)

    for (let i = 0; i < 5; i++) {
      scheduleTodoReload()
      vi.advanceTimersByTime(50)
    }
    expect(request).not.toHaveBeenCalled()

    vi.advanceTimersByTime(150)
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('todo/list', {})
  })
})

describe('todos/sound', () => {
  afterEach(() => {
    vi.useRealTimers()
    _resetTodoSoundForTest()
    vi.unstubAllGlobals()
  })

  it('caches sound preference in memory and auto-suspends AudioContext after idle', () => {
    vi.useFakeTimers()
    const getItem = vi.fn(() => 'on')
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { getItem, setItem })

    const suspend = vi.fn().mockResolvedValue(undefined)
    const resume = vi.fn().mockResolvedValue(undefined)
    let ctxState: AudioContextState = 'running'
    class FakeAudioContext {
      currentTime = 0
      sampleRate = 44100
      destination = {}
      get state() {
        return ctxState
      }
      suspend = vi.fn(() => {
        ctxState = 'suspended'
        return suspend()
      })
      resume = vi.fn(() => {
        ctxState = 'running'
        return resume()
      })
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn().mockReturnValue({ connect: vi.fn() }),
          start: vi.fn(),
          stop: vi.fn(),
        }
      }
      createGain() {
        return {
          gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(),
        }
      }
    }
    vi.stubGlobal('window', {
      AudioContext: FakeAudioContext,
      addEventListener: vi.fn(),
    })

    // Repeated checks hit localStorage only once.
    expect(isTodoSoundEnabled()).toBe(true)
    expect(isTodoSoundEnabled()).toBe(true)
    expect(getItem).toHaveBeenCalledTimes(1)

    playTodoSound('tick')
    expect(suspend).not.toHaveBeenCalled()

    // After idle timeout, AudioContext suspends so CoreAudio isn't kept awake.
    vi.advanceTimersByTime(2500)
    expect(suspend).toHaveBeenCalledTimes(1)

    // Next sound cleanly resumes the suspended AudioContext.
    playTodoSound('tick')
    expect(resume).toHaveBeenCalledTimes(1)

    // Turning sound off updates cache and suspends immediately.
    setTodoSoundEnabled(false)
    expect(isTodoSoundEnabled()).toBe(false)
    expect(getItem).toHaveBeenCalledTimes(1)
    expect(suspend).toHaveBeenCalledTimes(2)
  })
})
