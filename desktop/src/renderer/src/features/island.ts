// What the island at the notch shows (`src/main/island.ts`), worked out from
// the agents as the phone's Live Activity is: the conversations that wait
// for you, run, failed or ended unread, most pressing first; and what is
// pressed on it (open one, answer an approval) done here.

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

/** What is left of each provider family's plan: its week, else its 5 hours (without families hidden from the pill). */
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

/** Whether this Mac shows a notch (`src/main/island.ts`): where it does, the island is on unless turned off. */
export const useHasNotch = create<{ notch: boolean }>(() => ({ notch: false }))

/** The island shown, as Settings › Notch and this Mac's screens have it. */
function islandOn(): boolean {
  return notchIslandOn(useSettings.getState().notchIsland, useHasNotch.getState().notch)
}

/** …and the mark in the menu bar. */
function menuBarOn(): boolean {
  return menuBarIconOn(useSettings.getState().menuBarIcon, useHasNotch.getState().notch)
}

if (bridge) {
  let last = ''
  let before: IslandRow[] | null = null
  let bump = 0
  let scope: string | null = focusedProject()
  const push = () => {
    const { agents, providers, loaded } = useApp.getState()
    // Focus mode: only the project in focus (`@/store/focus`).
    const all = islandRowsOf(agents, providers).filter((r) => inFocus(agents[r.id]))
    // Entering or leaving focus changes the rows, not what happened: nothing to hear.
    const focusChanged = focusedProject() !== scope
    scope = focusedProject()
    if (focusChanged) before = all
    // What changed bounces the island and, as Settings › Notifications › Sound chooses, is heard in 8 bits; not the
    // lists' first coming.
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
  useApp.subscribe((s, prev) => {
    if (s.agents !== prev.agents || s.providers !== prev.providers || s.loaded !== prev.loaded) push()
  })
  onLang(push)
  useLimits.subscribe(push)
  useFocus.subscribe((s, prev) => s.projectId !== prev.projectId && push())
  push()

  // The island shown where there is a notch, the mark in the menu bar where there is none, each unless turned off
  // (or once turned on elsewhere; Settings › Notch).
  // Neither made until the main process says whether there is a notch: the mark would otherwise show for a moment
  // on a Mac with one.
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
    if (s.hiddenUsage !== prev.hiddenUsage) push()
  })

  bridge.onAsk((ask) => {
    if (ask.kind === 'open') {
      const agents = useApp.getState().agents
      const target = agents[ask.agentId]
      if (target && isSupervisedWorker(target)) {
        // Walk up to the top-level non-supervised ancestor (cycle-safe) so nested grandchildren open under their main thread.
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
