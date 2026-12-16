import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: () => {} },
  net: { fetch: () => {} },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: { openPath: () => {} },
}))

const { addBoundedSet, setBoundedMap } = await import('./timeline')

describe('main/timeline bounded caches', () => {
  it('evicts oldest entries from bounded Set and refreshes re-added keys', () => {
    const set = new Set<string>()
    for (let i = 0; i < 6; i++) addBoundedSet(set, `k${i}`, 4)
    expect([...set]).toEqual(['k2', 'k3', 'k4', 'k5'])
    addBoundedSet(set, 'k2', 4)
    addBoundedSet(set, 'k6', 4)
    expect([...set]).toEqual(['k4', 'k5', 'k2', 'k6'])
  })

  it('evicts oldest entries from bounded Map and refreshes updated keys', () => {
    const map = new Map<string, number>()
    for (let i = 0; i < 6; i++) setBoundedMap(map, `s${i}`, i, 4)
    expect([...map.keys()]).toEqual(['s2', 's3', 's4', 's5'])
    setBoundedMap(map, 's2', 99, 4)
    setBoundedMap(map, 's6', 6, 4)
    expect([...map.keys()]).toEqual(['s4', 's5', 's2', 's6'])
    expect(map.get('s2')).toBe(99)
  })
})
