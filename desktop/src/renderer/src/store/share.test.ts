import { describe, expect, it } from 'vitest'
import { changeOf, withChange } from './share'

describe('what one window tells the others', () => {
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
})
