// Terminals, files and the editor: the Terminal panel under the
// conversation, the Files panel beside it, their commands and keys.

import { FolderTree, LoaderCircle, SquareTerminal } from 'lucide-react'
import { type ComponentType, lazy, Suspense } from 'react'
import type { Workspace } from '@/lib/model'
import { registerCommands, registerPanel } from '@/lib/registry'
import { useApp } from '@/store/app'
import { openPanel, togglePanel } from '@/store/layout'
import { FILES_PANEL, saveShownFile } from './files'
import { createTerminal, TERMINAL_PANEL } from './terminals'

/** A panel loaded when first opened: xterm and CodeMirror stay out of the app's first load. */
function later(load: () => Promise<ComponentType<{ workspace: Workspace }>>): ComponentType<{ workspace: Workspace }> {
  const Panel = lazy(() => load().then((component) => ({ default: component })))
  return function LaterPanel(props) {
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
          </div>
        }
      >
        <Panel {...props} />
      </Suspense>
    )
  }
}

const FilesPanel = later(() => import('./FilesPanel').then((m) => m.FilesPanel))
const TerminalPanel = later(() => import('./TerminalPanel').then((m) => m.TerminalPanel))

registerPanel({
  id: FILES_PANEL,
  label: 'Files',
  icon: <FolderTree className="size-4" />,
  placement: 'right',
  order: 40,
  component: FilesPanel,
  shortcut: '⇧⌘E',
})

registerPanel({
  id: TERMINAL_PANEL,
  label: 'Terminal',
  icon: <SquareTerminal className="size-4" />,
  placement: 'bottom',
  order: 60,
  component: TerminalPanel,
  shortcut: '⌘J',
})

const openWorkspace = () => {
  const { view, workspaces } = useApp.getState()
  return view.kind === 'workspace' ? workspaces[view.workspaceId] : undefined
}

const inWorkspace = () => !!openWorkspace()

const toggleTerminal = () => togglePanel(TERMINAL_PANEL, 'bottom')
const toggleFiles = () => togglePanel(FILES_PANEL, 'right')
const newTerminal = () => {
  const workspace = openWorkspace()
  if (!workspace) return
  openPanel(TERMINAL_PANEL, 'bottom')
  void createTerminal(workspace)
}

registerCommands([
  { id: 'terminal.toggle', label: 'Toggle terminal', group: 'View', shortcut: '⌘J', keywords: ['shell', 'console'], run: toggleTerminal, when: inWorkspace },
  { id: 'terminal.new', label: 'New terminal', group: 'Terminal', shortcut: '⌃⇧`', keywords: ['shell', 'console'], run: newTerminal, when: inWorkspace },
  { id: 'files.toggle', label: 'Toggle files', group: 'View', shortcut: '⇧⌘E', keywords: ['explorer', 'tree', 'editor'], run: toggleFiles, when: inWorkspace },
])

// Caught before anything focused (a terminal, the editor) takes the key.
window.addEventListener(
  'keydown',
  (e) => {
    if (!inWorkspace() || e.altKey || e.repeat) return
    const backquote = e.code === 'Backquote'
    let run: (() => void) | null = null
    if (e.ctrlKey && !e.metaKey && backquote) run = e.shiftKey ? newTerminal : toggleTerminal
    else if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyJ') run = toggleTerminal
    else if (e.metaKey && !e.ctrlKey && e.shiftKey && e.code === 'KeyE') run = toggleFiles
    else if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyS') {
      const workspace = openWorkspace()
      if (!workspace || !saveShownFile(workspace.directory)) return
      run = () => {}
    }
    if (!run) return
    e.preventDefault()
    e.stopPropagation()
    run()
  },
  true,
)
