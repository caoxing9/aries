import { describe, expect, it } from 'vitest'
import { moveEarlierKeys } from './earlier'

class Memory implements Storage {
  private map = new Map<string, string>()
  get length(): number {
    return this.map.size
  }
  clear(): void {
    this.map.clear()
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
    Object.defineProperty(this, key, { value, enumerable: true, configurable: true })
  }
}

describe('moveEarlierKeys', () => {
  it('moves sophon.* to aries.*, keeping what is there already', () => {
    const storage = new Memory()
    storage.setItem('sophon.layout', '{"sidebar":300}')
    storage.setItem('sophon.settings', '{"old":true}')
    storage.setItem('aries.settings', '{"new":true}')
    storage.setItem('other', 'x')
    moveEarlierKeys(storage)
    expect(storage.getItem('aries.layout')).toBe('{"sidebar":300}')
    expect(storage.getItem('aries.settings')).toBe('{"new":true}')
    expect(storage.getItem('sophon.layout')).toBeNull()
    expect(storage.getItem('sophon.settings')).toBeNull()
    expect(storage.getItem('other')).toBe('x')
  })
})
