import { describe, expect, it } from 'vitest'
import { HISTORY_LIMIT, startHistory, step, visit } from './history'

const same = (a: string, b: string) => a === b
const all = () => true

describe('history', () => {
  it('goes back and forward over the views visited', () => {
    let h = startHistory('home')
    h = visit(h, 'a', same)
    h = visit(h, 'b', same)
    h = step(h, 'back', all)!
    expect(h.current).toBe('a')
    h = step(h, 'back', all)!
    expect(h.current).toBe('home')
    expect(step(h, 'back', all)).toBeNull()
    h = step(h, 'forward', all)!
    expect(h).toEqual({ back: ['home'], current: 'a', forward: ['b'] })
  })

  it('drops what was ahead when going somewhere new', () => {
    let h = visit(visit(startHistory('home'), 'a', same), 'b', same)
    h = visit(step(h, 'back', all)!, 'c', same)
    expect(h).toEqual({ back: ['home', 'a'], current: 'c', forward: [] })
  })

  it('does not step for the view already shown', () => {
    const h = visit(startHistory('home'), 'home', same)
    expect(h.back).toEqual([])
  })

  it('passes over views that are gone', () => {
    let h = visit(visit(visit(startHistory('home'), 'gone', same), 'b', same), 'c', same)
    h = step(h, 'back', (v) => v !== 'gone')!
    h = step(h, 'back', (v) => v !== 'gone')!
    expect(h.current).toBe('home')
    expect(h.forward).toEqual(['b', 'c'])
  })

  it('keeps only so many steps', () => {
    let h = startHistory(0)
    for (let i = 1; i <= HISTORY_LIMIT + 10; i++) h = visit(h, i, (a, b) => a === b)
    expect(h.back.length).toBe(HISTORY_LIMIT)
  })
})
