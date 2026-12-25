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

export function runCommand(id: string): boolean {
  const command = useRegistry.getState().commands.find((c) => c.id === id)
  if (!command || (command.when && !command.when())) return false
  command.run()
  return true
}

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

  if (bridge.platform === 'darwin') document.documentElement.classList.add('vibrant')

  watchPresence()
  if (isMainWindow) startAppWide(bridge)
  else
    useApp.subscribe((state, before) => {
      if (state.view === before.view && state.agents === before.agents) return
      const id = openAgentId()
      const agent = id ? state.agents[id] : undefined
      document.title = agent ? conversationTitle(agent) : 'Aries'
    })

  startShell()
}

function startAppWide(bridge: AriesBridge): void {
  bridge.setAppIcon?.(useSettings.getState().appIcon)
  useSettings.subscribe((settings, before) => {
    if (settings.appIcon !== before.appIcon) bridge.setAppIcon?.(settings.appIcon)
  })

  let badge = 0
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
      const approval = alert.kind === 'needs-you' && alert.permission.kind !== 'question'
      const wanted =
        alert.kind === 'finished'
          ? (settings.notifyFinished ?? (settings.notifyOnFinish ? 'away' : 'never')) !== 'never'
          : approval
            ? (settings.notifyApproval ?? settings.notifyOnAttention)
            : settings.notifyOnAttention
      if (!wanted) continue
      if (!inFocus(alert.agent)) continue
      const onScreen = seenNow(alert.agent.id)
      if (alert.kind === 'finished' && settings.notifyFinished !== 'always' && onScreen) continue
      if ((approval || alert.kind === 'limited') && onScreen) continue
      const workspace = alert.agent.workspaceId ? state.workspaces[alert.agent.workspaceId] : undefined
      const name = workspace ? placeName(workspace, state.projects) : undefined
      void bridge.notify({
        ...notificationText(alert, name),
        agentId: alert.agent.id,
        tag: alert.agent.id,
        silent: !systemSoundHeard(settings.alertSound),
      })
    }
  })
}
