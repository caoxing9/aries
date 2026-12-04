// The order a build reaches its testers in (`asc-testflight.mjs`), against a
// stand-in for App Store Connect: the announcement off first, the group
// after, and nothing handed to a group that Apple fills by itself.

import { describe, expect, it } from 'vitest'
import { handOutQuietly } from './asc-testflight.mjs'

const group = (id, name, auto) => ({
  id,
  type: 'betaGroups',
  attributes: { name, isInternalGroup: true, hasAccessToAllBuilds: auto },
})

/** App Store Connect with one app: its build goes through `states` (one each time it is asked for), its groups are `groups`. */
function connect({ states, groups, autoNotify = true, refuse }) {
  const calls = []
  const inGroups = new Set()
  let asked = 0
  let notify = autoNotify
  async function api(method, path, body) {
    calls.push(`${method} ${path.split('?')[0]}`)
    const status = refuse?.(method, path)
    if (status) throw Object.assign(new Error('refused'), { status })
    // As the real one: "Only one relationship filter can be applied."
    if (path.startsWith('betaGroups?') && path.includes('filter[app]') && path.includes('filter[builds]')) {
      throw Object.assign(new Error('only one relationship filter'), { status: 400 })
    }
    if (path.startsWith('apps?')) return { data: [{ id: 'app1', attributes: { bundleId: 'dev.example' } }] }
    if (path.startsWith('builds?')) {
      const state = states[Math.min(asked++, states.length - 1)]
      if (!state) return { data: [] }
      return {
        data: [
          {
            id: 'b1',
            attributes: { processingState: state },
            relationships: { buildBetaDetail: { data: { id: 'd1' } } },
          },
        ],
        included: [{ type: 'buildBetaDetails', id: 'd1', attributes: { autoNotifyEnabled: notify } }],
      }
    }
    if (method === 'PATCH' && path === 'buildBetaDetails/d1') {
      notify = body.data.attributes.autoNotifyEnabled
      return { data: { attributes: { autoNotifyEnabled: notify } } }
    }
    if (path.startsWith('betaGroups?') && path.includes('filter[builds]')) {
      return { data: groups.filter((g) => inGroups.has(g.id)) }
    }
    if (path.startsWith('betaGroups?')) return { data: groups }
    if (method === 'POST' && path === 'builds/b1/relationships/betaGroups') {
      // The build is handed out as it is set at this moment.
      for (const g of body.data) inGroups.add(`${g.id}${notify ? ' (announced)' : ''}`)
      for (const g of body.data) inGroups.add(g.id)
      return {}
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  return { api, calls, inGroups, notifies: () => notify }
}

function run(asc, more = {}) {
  const notes = []
  let clock = 0
  const done = handOutQuietly({
    api: asc.api,
    bundleId: 'dev.example',
    buildNumber: '1032',
    minutes: 1,
    annotate: (level, line) => notes.push(`${level}: ${line}`),
    say: () => undefined,
    pause: async () => void (clock += 15_000),
    now: () => clock,
    ...more,
  })
  return { done, notes }
}

describe('a build handed out without being announced', () => {
  it('turns the announcement off while it processes, then puts it in the internal group', async () => {
    const asc = connect({ states: [null, 'PROCESSING', 'PROCESSING', 'VALID'], groups: [group('g1', 'Team', false)] })
    const { done, notes } = run(asc)
    await done
    expect(asc.notifies()).toBe(false)
    expect([...asc.inGroups]).toEqual(['g1'])
    // Off before it is in the group, and set once.
    const patch = asc.calls.indexOf('PATCH buildBetaDetails/d1')
    const post = asc.calls.indexOf('POST builds/b1/relationships/betaGroups')
    expect(patch).toBeGreaterThan(-1)
    expect(post).toBeGreaterThan(patch)
    expect(asc.calls.filter((c) => c.startsWith('PATCH'))).toHaveLength(1)
    expect(notes).toEqual(['notice: Build 1032: handed to "Team", not announced by TestFlight'])
  })

  it('is not handed out before it is processed', async () => {
    const asc = connect({ states: ['PROCESSING'], groups: [group('g1', 'Team', false)] })
    const { done } = run(asc)
    await expect(done).rejects.toThrow(/not handed out in 1 minutes.*by hand/)
    expect(asc.notifies()).toBe(false)
    expect(asc.inGroups.size).toBe(0)
  })

  it('leaves a group that Apple fills by itself alone, and says to turn that off', async () => {
    const asc = connect({ states: ['VALID'], groups: [group('g1', 'Everyone', true)] })
    const { done, notes } = run(asc)
    await done
    expect(asc.notifies()).toBe(false)
    expect(asc.calls).not.toContain('POST builds/b1/relationships/betaGroups')
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/^warning: Build 1032: "Everyone" is given every build by TestFlight itself/)
    expect(notes[0]).toContain('likely too late')
    expect(notes[0]).toContain('Turn automatic distribution off')
  })

  it('does not put a build in a group twice', async () => {
    const asc = connect({ states: ['VALID'], groups: [group('g1', 'Team', false)], autoNotify: false })
    asc.inGroups.add('g1')
    await run(asc).done
    expect(asc.calls.filter((c) => c.startsWith('POST') || c.startsWith('PATCH'))).toEqual([])
  })

  it('has nothing to hand out of a build that failed', async () => {
    const asc = connect({ states: ['INVALID'], groups: [group('g1', 'Team', false)] })
    const { done, notes } = run(asc)
    await done
    expect(asc.inGroups.size).toBe(0)
    expect(notes).toEqual(['notice: Build 1032 is INVALID: TestFlight has nothing to hand out'])
  })

  it('tries again when App Store Connect refuses for now, and stops when the key may not', async () => {
    let refused = 0
    const busy = connect({
      states: ['VALID'],
      groups: [group('g1', 'Team', false)],
      refuse: (method) => (method === 'POST' && refused++ < 2 ? 409 : 0),
    })
    await run(busy).done
    expect([...busy.inGroups]).toEqual(['g1'])

    const forbidden = connect({
      states: ['VALID'],
      groups: [group('g1', 'Team', false)],
      refuse: (method) => (method === 'POST' ? 403 : 0),
    })
    await expect(run(forbidden).done).rejects.toMatchObject({ status: 403 })
    expect(forbidden.calls.filter((c) => c.startsWith('POST'))).toHaveLength(1)
  })
})
