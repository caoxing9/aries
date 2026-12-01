// The window around the app: full screen or not, focused or not, the app's
// own update, and back and forward over the views shown.

import { create } from 'zustand'
import type { UpdateState, WindowState } from '../../../shared/bridge'
import { type History, startHistory, step, visit } from '@sophon/core/history'
import { useRegistry } from '@/lib/registry'
import {
  draftAgent,
  openAgent,
  showHome,
  showNewWorkspace,
  showPage,
  useApp,
  type View,
} from './app'

interface Shell {
  window: WindowState
  update: UpdateState
  history: History<View>
}

export const useShell = create<Shell>(() => ({
  window: { fullScreen: false, focused: true },
  update: { status: 'idle' },
  history: startHistory<View>(useApp.getState().view),
}))

// ---------------------------------------------------------------------------
// Back and forward

const key = (v: View) =>
  JSON.stringify([
    v.kind,
    'workspaceId' in v ? v.workspaceId : '',
    'agentId' in v ? (v.agentId ?? '') : '',
    'projectId' in v ? (v.projectId ?? '') : '',
    'page' in v ? v.page : '',
    'params' in v ? (v.params ?? {}) : {},
  ])

const same = (a: View, b: View) => key(a) === key(b)

/** Whether a view can still be shown: its workspace, agent or page is still there. */
function stillThere(view: View): boolean {
  const { workspaces, agents } = useApp.getState()
  if (view.kind === 'workspace') {
    if (!workspaces[view.workspaceId]) return false
    return !view.agentId || (!!agents[view.agentId] && !agents[view.agentId].archived)
  }
  if (view.kind === 'page') return useRegistry.getState().pages.some((p) => p.id === view.page)
  return true
}

/** While a step back or forward shows its view: not a new step. */
let stepping = false

function show(view: View): void {
  stepping = true
  try {
    if (view.kind === 'home') showHome()
    else if (view.kind === 'new') showNewWorkspace(view.projectId)
    else if (view.kind === 'page') showPage(view.page, view.params)
    else if (view.agentId) openAgent(view.agentId)
    else draftAgent(view.workspaceId)
  } finally {
    stepping = false
  }
}

function go(direction: 'back' | 'forward'): void {
  const next = step(useShell.getState().history, direction, stillThere)
  if (!next) return
  useShell.setState({ history: next })
  show(next.current)
}

export const goBack = () => go('back')
export const goForward = () => go('forward')

useApp.subscribe((state, before) => {
  if (state.view === before.view || stepping) return
  useShell.setState((s) => ({ history: visit(s.history, state.view, same) }))
})

// ---------------------------------------------------------------------------
// The window and updates, from the main process

let started = false

export function startShell(): void {
  if (started || !window.sophon?.onWindowState) return
  started = true
  window.sophon.onWindowState((state) => useShell.setState({ window: state }))
  void window.sophon.windowState().then((state) => useShell.setState({ window: state }))
  window.sophon.updates.onState((update) => useShell.setState({ update }))
  void window.sophon.updates.state().then((update) => useShell.setState({ update }))
}
