// Property-based test suite for Aries Mobile bug-fix history (P65–P67).
// Deterministic Mulberry32 PRNG, zero external dependencies.

import { UPLOAD_LIMIT } from '@aries/core/conversation'
import type { Workspace } from '@aries/core/model'
import { describe, expect, it } from 'vitest'
import { planPicked } from './features/chat/picked'
import { newConversationPlace } from './features/projects/newPlace'

function makeRng(seed: number) {
  let s = seed >>> 0
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    int(min: number, max: number): number {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(p = 0.5): boolean {
      return next() < p
    },
    pick<T>(arr: readonly T[]): T {
      return arr[Math.floor(next() * arr.length)]
    },
  }
}

function mkWs(overrides: Partial<Workspace> & { id: string; projectId: string }): Workspace {
  return {
    projectName: 'P',
    projectRoot: `/work/${overrides.projectId}`,
    name: overrides.id,
    directory: `/work/${overrides.projectId}`,
    kind: 'local_checkout',
    status: 'done',
    additions: 0,
    deletions: 0,
    activityAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    archiving: false,
    scripts: [],
    ...overrides,
  }
}

describe('PBT history: mobile (P65–P66)', () => {
  it('P65: planPicked enforces video UPLOAD_LIMIT before read and classifies images/videos cleanly', () => {
    const rng = makeRng(6500)
    for (let i = 0; i < 200; i++) {
      const isVideo = rng.bool()
      const fileSize = rng.pick([0, 1024, UPLOAD_LIMIT, UPLOAD_LIMIT + 1, UPLOAD_LIMIT * 2, null])
      const mimeType = isVideo
        ? rng.pick(['video/mp4', 'video/quicktime', null])
        : rng.pick(['image/jpeg', 'image/png', 'image/webp', null])
      const res = planPicked({
        type: isVideo ? (mimeType ? undefined : 'video') : 'image',
        mimeType,
        fileName: rng.bool() ? `pick_${i}.dat` : null,
        fileSize,
      })
      if (isVideo) {
        if ((fileSize ?? 0) > UPLOAD_LIMIT) {
          expect(res.kind).toBe('too-large')
          expect(res.name.length).toBeGreaterThan(0)
        } else {
          expect(res.kind).toBe('video')
          if (res.kind === 'video') expect(res.mime.startsWith('video/')).toBe(true)
        }
      } else {
        expect(res.kind).toBe('image')
        if (res.kind === 'image') {
          expect(res.name.length).toBeGreaterThan(0)
          expect(res.mime.length).toBeGreaterThan(0)
        }
      }
    }
  })

  it('P66: newConversationPlace always escapes worktrees to project checkout or projectId', () => {
    const rng = makeRng(6600)
    for (let i = 0; i < 200; i++) {
      const pid = `proj-${i % 5}`
      const workspaces: Record<string, Workspace> = {}
      const hasHome = rng.bool(0.5)
      const hasAltCheckout = rng.bool(0.5)
      const homeArchiving = rng.bool(0.3)

      if (hasHome) {
        workspaces['home'] = mkWs({
          id: 'home',
          projectId: pid,
          directory: `/work/${pid}`,
          projectRoot: `/work/${pid}`,
          kind: 'local_checkout',
          archiving: homeArchiving,
        })
      }
      if (hasAltCheckout) {
        workspaces['alt'] = mkWs({
          id: 'alt',
          projectId: pid,
          directory: `/work/${pid}-other`,
          projectRoot: `/work/${pid}`,
          kind: 'checkout',
          archiving: false,
        })
      }
      // Unrelated project checkout must never be chosen
      workspaces['foreign'] = mkWs({
        id: 'foreign',
        projectId: 'other-proj',
        directory: '/work/other-proj',
        projectRoot: '/work/other-proj',
        kind: 'local_checkout',
      })

      const wt = mkWs({
        id: 'wt-1',
        projectId: pid,
        directory: `/work/${pid}/.wt/1`,
        projectRoot: `/work/${pid}`,
        kind: 'worktree',
      })
      workspaces[wt.id] = wt

      const place = newConversationPlace(wt, workspaces)
      if ('workspaceId' in place) {
        const chosen = workspaces[place.workspaceId]
        expect(chosen.kind).not.toBe('worktree')
        expect(chosen.projectId).toBe(pid)
        expect(chosen.archiving).toBe(false)
        if (hasHome && !homeArchiving) expect(place.workspaceId).toBe('home')
      } else {
        expect(place).toEqual({ projectId: pid })
        expect(hasHome && !homeArchiving).toBe(false)
        expect(hasAltCheckout).toBe(false)
      }

      // Non-worktree stays in its own workspace
      if (hasHome) {
        expect(newConversationPlace(workspaces['home'], workspaces)).toEqual({ workspaceId: 'home' })
      }
    }
  })
})
