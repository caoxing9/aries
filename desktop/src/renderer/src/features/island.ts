import { isSupervisedWorker } from '@aries/core/model'
import { onLang } from '@aries/core/i18n'
import { isZh } from '@/i18n'
import { answerPermission, newChatHere, openAgent, useApp } from '@/store/app'
import { create } from 'zustand'
import { chiptuneHeard, menuBarIconOn, notchIslandOn, useSettings } from '@/store/settings'
import { playTune } from '@/lib/chiptune'
import { useLimits } from './composer/bars'
import { accountSummaryLeft, groupUsageByFamily } from './pages/records'
import { openWorkerView } from './orchestration/store'
import type { IslandRow, IslandState } from '../../../shared/island'
import { heardRows, islandRowsOf, islandSound, islandStateOf } from './islandState'
import { focusedProject, inFocus, useFocus } from '@/store/focus'

function usageLeft(): IslandState['usage'] {
  const hidden = useSettings.getState().hiddenUsage
  const agents = useApp.getState().providers
  const now = Date.now()
  const raw = useLimits.get()
  const enabled = agents.length
    ? raw.filter((u) => {
        const known = agents.find((a) => a.id === u.id)
        return !known || known.enabled
      })
    : raw
  return groupUsageByFamily(enabled, agents, now).flatMap((g) => {
    if (hidden.includes(g.family)) return []
    const lefts = g.accounts.map((a) => accountSummaryLeft(a, now)).filter((v): v is number => v !== null)
    if (!lefts.length) return []
    const count = lefts.length
    const segments = count >= 2 && count <= 4 ? lefts : undefined
    const familyLeft = Math.round(lefts.reduce((a, b) => a + b, 0) / count)
    return [
      {
        id: g.family,
        name: g.name,
        left: familyLeft,
        ...(count > 1 ? { count } : {}),
        ...(segments ? { segments } : {}),
      },
    ]
  })
}

const bridge = typeof window !== 'undefined' ? window.aries?.island : undefined

export const useHasNotch = create<{ notch: boolean }>(() => ({ notch: false }))

function islandOn(): boolean {
  return notchIslandOn(useSettings.getState().notchIsland, useHasNotch.getState().notch)
}

function menuBarOn(): boolean {
  return menuBarIconOn(useSettings.getState().menuBarIcon, useHasNotch.getState().notch)
}

export function createIslandPushScheduler(
  run: () => void,
  doc: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> | undefined = typeof document !==
  'undefined'
    ? document
    : undefined,
  raf: ((cb: FrameRequestCallback) => number) | undefined = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : undefined,
  cancelRaf: ((id: number) => void) | undefined = typeof cancelAnimationFrame === 'function'
    ? cancelAnimationFrame
    : undefined,
): { schedule: () => void; dispose: () => void } {
  let scheduled = false
  let rafId: number | null = null
  const flush = () => {
    rafId = null
    if (!scheduled) return
    scheduled = false
    run()
  }
  const onVisibilityChange = () => {
    if (doc?.hidden && rafId !== null) {
      cancelRaf?.(rafId)
      rafId = null
      flush()
    }
  }
  doc?.addEventListener('visibilitychange', onVisibilityChange)
  return {
    schedule: () => {
      if (scheduled) return
      scheduled = true
      if (doc && !doc.hidden && raf) {
        rafId = raf(flush)
      } else {
        queueMicrotask(flush)
      }
    },
    dispose: () => {
      if (rafId !== null) {
        cancelRaf?.(rafId)
        rafId = null
      }
      scheduled = false
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
    },
  }
}

if (bridge) {
  let last = ''
  let before: IslandRow[] | null = null
  let bump = 0
  let scope: string | null = focusedProject()
  const push = () => {
    const { agents, providers, loaded } = useApp.getState()
    const all = islandRowsOf(agents, providers).filter((r) => inFocus(agents[r.id]))
    const focusChanged = focusedProject() !== scope
    scope = focusedProject()
    if (focusChanged) before = all
    const sound = loaded ? islandSound(before, heardRows(all, agents)) : null
    if (loaded) before = all
    if (sound && (islandOn() || menuBarOn())) bump += 1
    if (sound && chiptuneHeard(useSettings.getState().alertSound)) playTune(sound)
    const next = { ...islandStateOf(agents, providers, isZh(), all), bump, usage: usageLeft() }
    const json = JSON.stringify(next)
    if (json === last) return
    last = json
    bridge.push(next)
  }
  const { schedule: schedulePush } = createIslandPushScheduler(push)
  useApp.subscribe((s, prev) => {
    if (s.agents !== prev.agents || s.providers !== prev.providers || s.loaded !== prev.loaded) schedulePush()
  })
  onLang(schedulePush)
  useLimits.subscribe(schedulePush)
  useFocus.subscribe((s, prev) => s.projectId !== prev.projectId && schedulePush())
  push()

  let on: boolean | null = null
  let mark: boolean | null = null
  const follow = () => {
    if (islandOn() !== on) bridge.setEnabled((on = islandOn()))
    if (menuBarOn() !== mark) bridge.setMenuBar((mark = menuBarOn()))
  }
  bridge.setMenuBarSide(useSettings.getState().menuBarSide)
  let known = false
  useHasNotch.subscribe(() => known && follow())
  void bridge.hasNotch().then((notch) => {
    known = true
    useHasNotch.setState({ notch })
    follow()
  })
  bridge.onNotch((notch) => useHasNotch.setState({ notch }))
  useSettings.subscribe((s, prev) => {
    if (known && (s.notchIsland !== prev.notchIsland || s.menuBarIcon !== prev.menuBarIcon)) follow()
    if (s.menuBarSide !== prev.menuBarSide) bridge.setMenuBarSide(s.menuBarSide)
    if (s.hiddenUsage !== prev.hiddenUsage) schedulePush()
  })

  bridge.onAsk((ask) => {
    if (ask.kind === 'open') {
      const agents = useApp.getState().agents
      const target = agents[ask.agentId]
      if (target && isSupervisedWorker(target)) {
        let cur = target
        const seen = new Set<string>([cur.id])
        let topParentId: string | undefined
        while (isSupervisedWorker(cur)) {
          const nextId = cur.parentId || cur.lineage?.parentAgentId
          if (!nextId || seen.has(nextId)) break
          seen.add(nextId)
          const next = agents[nextId]
          if (!next || next.archived) break
          topParentId = next.id
          cur = next
        }
        if (topParentId) {
          openAgent(topParentId)
          openWorkerView(topParentId, ask.agentId)
          return
        }
      }
      openAgent(ask.agentId)
    } else if (ask.kind === 'new') newChatHere()
    else answerPermission(ask.agentId, ask.permissionId, ask.allow, ask.actionId ? { actionId: ask.actionId } : {})
  })
}
