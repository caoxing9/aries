// Terminals, files and the editor: the terminal
// panel under the workspace (⌘J, ⌃`), the explorer's Files page (⇧⌘F), a
// file opened from it as a tab of the workspace (⌘S saves it, ⌘W closes
// it), their commands and keys.

import { Folder, SquareTerminal } from 'lucide-react'
import { type ComponentType, lazy, Suspense } from 'react'
import type { Workspace } from '@aries/core/model'
import { registerCommands, registerPanel } from '@/lib/registry'
import { useApp } from '@/store/app'
import { closeExplorerTab, EXPLORER_FITS, openPanel, toggleExplorer, togglePanel, useLayout } from '@/store/layout'
import { closeArtifacts, useTimelineUi } from '../timeline/store'
import { closePane, usePanes } from '../tabs/store'
import { closeFile, FILES_PANEL, fileKey, isDirty, saveShownFile, shownFile, useFiles } from './files'
import { askTerminalFocus, createTerminal, killTerminal, TERMINAL_PANEL, useTerminals } from './terminals'
import { WorkingMark } from '@/features/shell/Mark'

/** A panel loaded when first opened: xterm and CodeMirror stay out of the app's first load. */
function later(load: () => Promise<ComponentType<{ workspace: Workspace }>>): ComponentType<{ workspace: Workspace }> {
  const Panel = lazy(() => load().then((component) => ({ default: component })))
  return function LaterPanel(props) {
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-muted-foreground">
            <WorkingMark className="size-4" />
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
  icon: <Folder className="size-4" />,
  placement: 'right',
  order: 40,
  component: FilesPanel,
  shortcut: '⇧⌘F',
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

/** ⌘J, ⌃`: the panel shown takes the keyboard (put away, it no longer asks). */
const toggleTerminal = () => {
  togglePanel(TERMINAL_PANEL, 'bottom')
  askTerminalFocus(useLayout.getState().bottom === TERMINAL_PANEL)
}
const toggleFiles = () => togglePanel(FILES_PANEL, 'right')
const newTerminal = () => {
  const workspace = openWorkspace()
  if (!workspace) return
  openPanel(TERMINAL_PANEL, 'bottom')
  void createTerminal(workspace).then(() => askTerminalFocus())
}

registerCommands([
  {
    id: 'terminal.new',
    label: 'New terminal',
    group: 'Actions',
    shortcut: '⇧⌃`',
    keywords: ['shell', 'console'],
    run: newTerminal,
    when: inWorkspace,
  },
  {
    id: 'terminal.toggle',
    label: 'Toggle terminal',
    group: 'Actions',
    shortcut: '⌃`',
    keywords: ['shell', 'console'],
    run: toggleTerminal,
    when: inWorkspace,
  },
  {
    id: 'files.toggle',
    label: 'Show files',
    group: 'Actions',
    shortcut: '⇧⌘F',
    keywords: ['tree', 'explorer'],
    run: toggleFiles,
    when: inWorkspace,
  },
])

/** ⌘W: the artifact shown large, the terminal the keyboard is in, else the file or diff shown, else the explorer's tab, else the empty explorer itself. False when there is none: the window closes. */
function closeShown(): boolean {
  const workspace = openWorkspace()
  if (!workspace) return false
  if (useTimelineUi.getState().viewing) {
    closeArtifacts()
    return true
  }
  const cwd = workspace.directory
  const el = document.activeElement
  if (el?.closest('[data-panel="terminal"]')) {
    const id = useTerminals.getState().active[cwd]
    if (!id) return false
    if (useTerminals.getState().lists[cwd]?.length === 1) useLayout.setState({ bottom: null })
    killTerminal(cwd, id)
    return true
  }
  const pane = usePanes.getState().shown[cwd]
  if (!pane) return closeExplorerShown()
  const file = shownFile(cwd)
  // Unsaved: the tab's own × asks first; ⌘W leaves it be.
  if (file && isDirty(useFiles.getState().files[fileKey(cwd, file)])) return false
  if (file) closeFile(cwd, file)
  else closePane(cwd)
  return true
}

/** The explorer's tab shown, when the explorer is on screen; with no tab (its launcher), the explorer is put away. */
function closeExplorerShown(): boolean {
  const { explorerOpen, explorerTab } = useLayout.getState()
  if (!explorerOpen || window.innerWidth < EXPLORER_FITS) return false
  if (explorerTab) closeExplorerTab(explorerTab)
  else toggleExplorer()
  return true
}

// Caught before anything focused (a terminal, the editor) takes the key.
window.addEventListener(
  'keydown',
  (e) => {
    if (!inWorkspace() || e.altKey || e.repeat) return
    const backquote = e.code === 'Backquote'
    let run: (() => void) | null = null
    if (e.ctrlKey && !e.metaKey && backquote) run = e.shiftKey ? newTerminal : toggleTerminal
    else if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyJ') run = toggleTerminal
    else if (e.metaKey && !e.ctrlKey && e.shiftKey && e.code === 'KeyF') run = toggleFiles
    else if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyW') {
      if (!closeShown()) return
      run = () => {}
    } else if (e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyS') {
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
