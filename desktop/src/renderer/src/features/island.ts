// What the island at the notch shows (`src/main/island.ts`), worked out from
// the agents as the phone's Live Activity is: the conversations that wait
// for you, run, failed or ended unread, most pressing first; and what is
// pressed on it (open one, answer an approval) done here.

import { onLang } from '@aries/core/i18n'
import { isZh } from '@/i18n'
import { answerPermission, newChatHere, openAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { playTune } from '@/lib/chiptune'
import { limitWindow, useLimits } from './composer/bars'
import type { IslandRow, IslandState } from '../../../shared/island'
import { islandRowsOf, islandSound, islandStateOf } from './islandState'

/** What is left of each plan: its week, else its 5 hours (as the usage pill reads them, without the plans taken out of it). */
function usageLeft(): IslandState['usage'] {
  const hidden = useSettings.getState().hiddenUsage
  return useLimits.get().flatMap((p) => {
    if (hidden.includes(p.id)) return []
    const used = (limitWindow(p, 7 * 86_400) ?? limitWindow(p, 5 * 3600))?.pct
    if (used === undefined) return []
    const name = p.id === 'codex' ? 'Codex' : p.id === 'claude' ? 'Claude' : p.name || p.id
    return [{ id: p.id, name, left: Math.round(Math.min(100, Math.max(0, 100 - used))) }]
  })
}

const bridge = typeof window !== 'undefined' ? window.aries?.island : undefined
if (bridge) {
  let last = ''
  let before: IslandRow[] | null = null
  let bump = 0
  const push = () => {
    const { agents, providers, loaded } = useApp.getState()
    const all = islandRowsOf(agents, providers)
    // What changed is heard (Settings › Notch › Sounds), with a bounce of the island; not the lists' first coming.
    const sound = loaded ? islandSound(before, all) : null
    if (loaded) before = all
    const { notchIsland, notchSound } = useSettings.getState()
    if (sound && notchIsland) {
      bump += 1
      if (notchSound) playTune(sound)
    }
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
  push()

  // Shown unless turned off in Settings › Notch.
  bridge.setEnabled(useSettings.getState().notchIsland)
  useSettings.subscribe((s, prev) => {
    if (s.notchIsland !== prev.notchIsland) bridge.setEnabled(s.notchIsland)
    if (s.hiddenUsage !== prev.hiddenUsage) push()
  })

  bridge.onAsk((ask) => {
    if (ask.kind === 'open') openAgent(ask.agentId)
    else if (ask.kind === 'new') newChatHere()
    else answerPermission(ask.agentId, ask.permissionId, ask.allow, ask.actionId ? { actionId: ask.actionId } : {})
  })
}
