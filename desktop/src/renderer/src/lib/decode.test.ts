import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeInto } from './decode'

describe('decodeInto', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns immediately without animating when data-motion is reduced or document is hidden', () => {
    const replaceChildren = vi.fn()
    const el = {
      textContent: '',
      firstChild: {},
      replaceChildren,
    } as unknown as HTMLElement

    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
    vi.stubGlobal('document', {
      hidden: false,
      documentElement: { dataset: { motion: 'reduced' } },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    const stopReduced = decodeInto(el, 'Hello', 100, 30)
    expect(el.textContent).toBe('Hello')
    expect(replaceChildren).not.toHaveBeenCalled()
    stopReduced()

    vi.stubGlobal('document', {
      hidden: true,
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })

    const stopHidden = decodeInto(el, 'World', 100, 30)
    expect(el.textContent).toBe('World')
    expect(replaceChildren).not.toHaveBeenCalled()
    stopHidden()
  })

  it('stops cleanly and restores full text when visibilitychange hides the document', () => {
    const listeners = new Map<string, () => void>()
    const doc = {
      hidden: false,
      documentElement: { dataset: {} },
      createRange: () => ({
        setStart: vi.fn(),
        setEnd: vi.fn(),
        getBoundingClientRect: () => ({ width: 8 }),
      }),
      createElement: () => ({ style: { cssText: '', fontFamily: '' }, textContent: '' }),
      addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    }
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
    vi.stubGlobal('document', doc)

    const el = {
      textContent: '',
      firstChild: {},
      replaceChildren: vi.fn(),
    } as unknown as HTMLElement

    decodeInto(el, 'Hi', 500, 50)
    expect(el.replaceChildren).toHaveBeenCalledTimes(1)
    expect(listeners.has('visibilitychange')).toBe(true)

    doc.hidden = true
    listeners.get('visibilitychange')?.()

    expect(el.textContent).toBe('Hi')
    expect(listeners.has('visibilitychange')).toBe(false)
  })
})
