// The app's keyboard shortcuts, as the NSH app has them
// (`src/ui/desktop/shortcuts.rs`): ⌘K the palette, ⌘N a new workspace, ⌘T a
// new conversation here, ⌘B the sidebar, ⌘, the settings, ⌘1–9 the
// sidebar's first to ninth workspace, ⌘L the composer; ⇧⌘T a terminal, ⌘E
// the explorer, ⇧⌘F the files, ⇧⌘B the browser and ⌘P a changed file, by
// the command of the feature that has them. Any other command registered
// with a shortcut is run by its keys too, unless that feature bound them
// itself.

import { useEffect } from 'react'
import { type CommandDef, registerCommands, useRegistry } from '@/lib/registry'
import { toggleSidebar } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { draftAgent, openWorkspace, showNewWorkspace, showPage, useApp } from '@/store/app'
import { digitOf, matches, parseShortcut } from './keys'
import { sidebarWorkspaces } from './records'
import { openPalette, usePages } from './store'

/** A new conversation in the open workspace; elsewhere, a new workspace. */
export function newConversation(): void {
  const view = useApp.getState().view
  if (view.kind === 'workspace') draftAgent(view.workspaceId)
  else showNewWorkspace()
}

/** The sidebar's `n`th workspace (1 is the first). */
export function openNth(n: number): void {
  const { projects, workspaces } = useApp.getState()
  const w = sidebarWorkspaces(projects, workspaces)[n - 1]
  if (w) openWorkspace(w.id)
}

// The ids the menu bar sends (src/main/menu.ts) where they are these keys' too.
const CORE = new Set(['palette.open', 'workspace.new', 'conversation.new', 'sidebar.toggle', 'settings.open'])

/**
 * The NSH app's other keys, each run by the first of these commands that a
 * feature registered and offers now (`[shift, key]`).
 */
const NSH_KEYS: [boolean, string, string[]][] = [
  [true, 't', ['terminal.new']],
  [false, 'e', ['explorer.toggle', 'files.toggle']],
  [true, 'f', ['files.show', 'files.toggle']],
  [true, 'b', ['browser.open']],
  [false, 'p', ['review.changed-files', 'changes.find']],
]

/** ⌘L, a browser's address bar: to the composer on screen, to type. */
function focusComposer(): void {
  const all = document.querySelectorAll<HTMLElement>('main textarea, main [contenteditable="true"]')
  all[all.length - 1]?.focus()
}

registerCommands([
  { id: 'palette.open', label: 'Command palette', group: 'Actions', shortcut: '⌘K', keywords: ['commands'], run: () => openPalette(true) },
  { id: 'workspace.new', label: 'New workspace', group: 'Actions', shortcut: '⌘N', keywords: ['create', 'start'], run: () => showNewWorkspace() },
  {
    id: 'conversation.new',
    label: 'New conversation',
    group: 'Actions',
    shortcut: '⌘T',
    keywords: ['chat', 'agent', 'tab'],
    run: newConversation,
    when: () => useApp.getState().view.kind === 'workspace',
  },
  { id: 'sidebar.toggle', label: 'Toggle sidebar', group: 'Actions', shortcut: '⌘B', keywords: ['hide', 'show'], run: toggleSidebar },
  { id: 'composer.focus', label: 'Focus the composer', group: 'Actions', shortcut: '⌘L', keywords: ['type', 'message'], run: focusComposer },
])

function runCommand(c: CommandDef): void {
  if (c.when && !c.when()) return
  c.run()
}

/** Binds the shortcuts for as long as the app is shown. */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.metaKey || e.ctrlKey)) return
      const plain = e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
      const key = e.code.startsWith('Key') ? e.code.slice(3).toLowerCase() : e.key.toLowerCase()
      if (plain && key === 'k') {
        e.preventDefault()
        openPalette(!usePages.getState().paletteOpen)
        return
      }
      if (plain && key === 'n') {
        e.preventDefault()
        openPalette(false)
        showNewWorkspace()
        return
      }
      if (plain && key === 't') {
        e.preventDefault()
        openPalette(false)
        newConversation()
        return
      }
      if (plain && key === 'b') {
        e.preventDefault()
        toggleSidebar()
        return
      }
      if (plain && key === 'l') {
        e.preventDefault()
        openPalette(false)
        focusComposer()
        return
      }
      if (e.metaKey && !e.ctrlKey && !e.altKey) {
        const bound = NSH_KEYS.find(([shift, k]) => shift === e.shiftKey && k === key)
        const commands = useRegistry.getState().commands
        const command = bound?.[2].map((id) => commands.find((c) => c.id === id)).find((c) => !!c && (!c.when || c.when()))
        if (command) {
          setTimeout(() => {
            if (!e.defaultPrevented) runCommand(command)
          })
          return
        }
      }
      if (plain && e.code === 'Comma') {
        e.preventDefault()
        openPalette(false)
        showPage('settings')
        return
      }
      const n = digitOf(e)
      // Settings › General › Number shortcuts.
      if (n !== null && useSettings.getState().numberShortcuts !== false) {
        e.preventDefault()
        openPalette(false)
        openNth(n)
        return
      }
      // Another feature's command by its shortcut: once every listener has
      // had the press, and only if none took it.
      const command = useRegistry
        .getState()
        .commands.find((c) => !CORE.has(c.id) && c.shortcut && parseShortcut(c.shortcut) && matches(e, parseShortcut(c.shortcut)!))
      if (command) {
        setTimeout(() => {
          if (!e.defaultPrevented) runCommand(command)
        })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
