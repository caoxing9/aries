// The app as a Mac app: the menu bar's commands, system notifications and
// the Dock's badge, the appearance, `aries://` links, and the translucent
// sidebar. The main process's half is in `src/main/`.

import './serviceUpgrade'
import './frame'
import { alertsBetween, notificationText, placeName, waitingCount } from '@aries/core/attention'
import { conversationTitle } from '@aries/core/sidebar'
import { registerCommands, useRegistry } from '@/lib/registry'
import { isMainWindow, openInNewWindow } from '@/lib/window'
import {
  addProject,
  newChatHere,
  notify,
  openAgent,
  openAgentId,
  openWorkspace,
  showNewWorkspace,
  useApp,
} from '@/store/app'
import { toggleSidebar } from '@/store/layout'
import { agentsInFocus, inFocus, toggleFocus, useFocus } from '@/store/focus'
import { systemSoundHeard, useSettings } from '@/store/settings'
import { goBack, goForward, startShell } from '@/store/shell'
import { seenNow, watchPresence } from './presence'

const bridge = typeof window !== 'undefined' ? window.aries : undefined
type AriesBridge = NonNullable<typeof bridge>

registerCommands([
  { id: 'sidebar.toggle', label: 'Toggle Sidebar', group: 'View', shortcut: '⌘B', run: toggleSidebar },
  {
    id: 'focus.toggle',
    label: 'Focus Mode',
    group: 'View',
    shortcut: '⌥⌘F',
    keywords: ['focus', 'zen', 'quiet', 'do not disturb'],
    run: toggleFocus,
  },
  { id: 'navigate.back', label: 'Back', group: 'View', shortcut: '⌘[', run: goBack },
  { id: 'navigate.forward', label: 'Forward', group: 'View', shortcut: '⌘]', run: goForward },
  { id: 'workspace.new', label: 'New Workspace', group: 'File', shortcut: '⌘N', run: () => showNewWorkspace() },
  {
    id: 'conversation.new',
    label: 'New Conversation',
    group: 'File',
    shortcut: '⌘T',
    keywords: ['agent', 'tab'],
    run: newChatHere,
  },
  {
    id: 'conversation.window',
    label: 'Open conversation in new window',
    group: 'Conversation',
    when: () => !!openAgentId(),
    run: () => {
      const id = openAgentId()
      if (id) openInNewWindow(id)
    },
  },
  {
    id: 'project.add',
    label: 'Add Project…',
    group: 'File',
    shortcut: '⇧⌘O',
    keywords: ['folder'],
    run: () => void addProject(),
  },
  {
    id: 'diagnostics.copy',
    label: 'Copy Diagnostics',
    group: 'Help',
    keywords: ['log', 'bug', 'report', 'version'],
    run: () => {
      bridge
        ?.copyDiagnostics()
        .then(() => notify('Diagnostics copied: paste them into your report.'))
        .catch((error: Error) => notify(`Could not collect diagnostics: ${error.message}`, 'error'))
    },
  },
  {
    id: 'updates.check',
    label: 'Check for Updates',
    group: 'Help',
    keywords: ['version', 'upgrade'],
    run: () => void bridge?.updates.check(),
  },
])

/** A menu item chosen: the registry's command with its id, when it applies now. */
export function runCommand(id: string): boolean {
  const command = useRegistry.getState().commands.find((c) => c.id === id)
  if (!command || (command.when && !command.when())) return false
  command.run()
  return true
}

/** `aries://agent/<id>` and `aries://workspace/<id>` open what they name; other links are other features'. */
function openLink(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return
  }
  const [id] = parsed.pathname.replace(/^\/+/, '').split('/')
  if (!id) return
  if (parsed.hostname === 'agent') openAgent(decodeURIComponent(id))
  else if (parsed.hostname === 'workspace') openWorkspace(decodeURIComponent(id))
}

if (bridge?.onMenu) {
  bridge.onMenu((id) => {
    if (!runCommand(id)) console.info(`menu: no command ${id} here`)
  })
  bridge.onOpenUrl(openLink)
  bridge.onNotificationClick((agentId) => {
    if (useApp.getState().agents[agentId]) openAgent(agentId)
  })

  // The sidebar shows the window's material through: on macOS only, where there is one.
  if (bridge.platform === 'darwin') document.documentElement.classList.add('vibrant')

  watchPresence()
  if (isMainWindow) startAppWide(bridge)
  else
    // The Window menu and Mission Control tell the windows apart by it.
    useApp.subscribe((state, before) => {
      if (state.view === before.view && state.agents === before.agents) return
      const id = openAgentId()
      const agent = id ? state.agents[id] : undefined
      document.title = agent ? conversationTitle(agent) : 'Aries'
    })

  startShell()
}

/** What is done once for the whole app, by the main window: the Dock's icon and badge, the notifications. */
function startAppWide(bridge: AriesBridge): void {
  // The window, the menus and `prefers-color-scheme`: `applyLook` (pages/look) sets them,
  // so a background of one's own and the Theme setting never pull against each other.
  // The Dock's icon too (the main process shows the one kept before this page loads).
  bridge.setAppIcon?.(useSettings.getState().appIcon)
  useSettings.subscribe((settings, before) => {
    if (settings.appIcon !== before.appIcon) bridge.setAppIcon?.(settings.appIcon)
  })

  // Notifications when an agent finishes or asks for something, unless it
  // is the one in front of you; the Dock's badge counts those that ask.
  let badge = 0
  // In focus mode, the badge counts the project in focus only (`@/store/focus`).
  const setBadge = () => {
    const waiting = waitingCount(agentsInFocus(useApp.getState().agents))
    if (waiting !== badge) {
      badge = waiting
      bridge.setBadge(waiting)
    }
  }
  useFocus.subscribe((s, prev) => s.projectId !== prev.projectId && setBadge())
  useApp.subscribe((state, before) => {
    if (state.agents === before.agents) return
    setBadge()
    const settings = useSettings.getState()
    for (const alert of alertsBetween(before.agents, state.agents)) {
      // Settings › General › Notifications: a finished turn never, only while away, or always; approvals;
      // questions and errors (a turn the usage limit stopped among them).
      const approval = alert.kind === 'needs-you' && alert.permission.kind !== 'question'
      const wanted =
        alert.kind === 'finished'
          ? (settings.notifyFinished ?? (settings.notifyOnFinish ? 'away' : 'never')) !== 'never'
          : approval
            ? (settings.notifyApproval ?? settings.notifyOnAttention)
            : settings.notifyOnAttention
      if (!wanted) continue
      // Focus mode: the other projects' wait, counted in the sidebar, for its recap.
      if (!inFocus(alert.agent)) continue
      // Unless it is the conversation someone is looking at, in any window
      // (a finished turn: unless always): one finished in another tab, or
      // while no one is here (the window left in front), says so. One the
      // usage limit stopped says when it goes on, under its last turn.
      const onScreen = seenNow(alert.agent.id)
      if (alert.kind === 'finished' && settings.notifyFinished !== 'always' && onScreen) continue
      if ((approval || alert.kind === 'limited') && onScreen) continue
      const workspace = alert.agent.workspaceId ? state.workspaces[alert.agent.workspaceId] : undefined
      const name = workspace ? placeName(workspace, state.projects) : undefined
      void bridge.notify({
        ...notificationText(alert, name),
        agentId: alert.agent.id,
        tag: alert.agent.id,
        // With the system's sound only when Settings › Notifications › Sound chooses it (the 8-bit one is `../island`'s).
        silent: !systemSoundHeard(settings.alertSound),
      })
    }
  })
}
