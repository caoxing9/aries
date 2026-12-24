import { describe, expect, it, vi } from 'vitest'

vi.mock('@/store/app', () => ({ notify: () => {}, useApp: { getState: () => ({}) } }))

import type { HostsState } from '../../../../shared/hosts'
import { computersOf } from './others'

const host = (id: string | null, name: string, named = false) => ({
  id,
  name,
  named,
  kind: 'mac' as const,
  detail: '',
  current: false,
})
const state = (patch: Partial<HostsState>): HostsState => ({
  spaces: [host(null, 'MacBook')],
  hosts: [host('mini', 'Mac mini')],
  lenders: [],
  current: null,
  via: 'local',
  error: null,
  computer: 'MacBook',
  localService: true,
  ...patch,
})
const seen = (s: HostsState, space: string | null = null) =>
  computersOf(s, space).map((c) => `${c.id ?? 'mac'}${c.current ? '*' : ''}`)

describe('computersOf', () => {
  it('lists none while no other computer is paired', () => {
    expect(computersOf(null, null)).toEqual([])
    expect(seen(state({ hosts: [] }))).toEqual([])
  })

  it('keeps this Mac first, whichever is in use', () => {
    expect(seen(state({}))).toEqual(['mac*', 'mini'])
    expect(seen(state({ current: 'mini' }))).toEqual(['mac', 'mini*'])
  })

  it('lists the space in use, or the one last used, for this Mac', () => {
    const spaces = [host(null, 'My space'), host('lin', 'Lin')]
    expect(seen(state({ spaces, current: 'lin' }))).toEqual(['lin*', 'mini'])
    expect(seen(state({ spaces, current: 'mini' }), 'lin')).toEqual(['lin', 'mini*'])
    // Removed since.
    expect(seen(state({ current: 'mini' }), 'lin')).toEqual(['mac', 'mini*'])
  })

  it('leaves this Mac out when it runs no agents', () => {
    expect(seen(state({ current: 'mini', localService: false }))).toEqual(['mini*'])
  })

  it('names this Mac only once it was given a name', () => {
    expect(computersOf(state({}), null)[0].name).toBeNull()
    expect(computersOf(state({ spaces: [host(null, 'Desk', true)] }), null)[0].name).toBe('Desk')
  })
})
