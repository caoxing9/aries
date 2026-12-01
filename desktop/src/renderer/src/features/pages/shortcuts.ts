// The app's keyboard shortcuts, as the NSH app has them: ⌘K the palette,
// ⌘N a new workspace, ⌘T a new conversation here, ⌘B the sidebar, ⌘, the
// settings, ⌘1–9 the sidebar's first to ninth workspace. Any other command
// registered with a shortcut (⇧⌘T, ⌘S, ⌘E from the feature that owns it) is
// run by its keys too, unless that feature bound them itself.

import { useEffect } from 'react'
import { type CommandDef, registerCommands, useRegistry } from '@/lib/registry'
import { toggleSidebar } from '@/store/layout'
import { newChatHere, showNewWorkspace, showPage } from '@/store/app'
import { openSidebarEntry } from '../Sidebar'
import { digitOf, matches, parseShortcut } from './keys'
import { openPalette, usePages } from './store'

/** ⌘T: a new conversation in the open conversation's project; elsewhere, a new workspace (`store::new_chat_here`). */
export function newConversation(): void {
  newChatHere()
}

/** The sidebar's `n`th row (1 is the first), as the sidebar lists them. */
export function openNth(n: number): void {
  openSidebarEntry(n)
}

// The ids the menu bar sends (src/main/menu.ts) where they are these keys' too.
const CORE = new Set(['palette.open', 'workspace.new', 'conversation.new', 'sidebar.toggle', 'settings.open'])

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
  },
  { id: 'sidebar.toggle', label: 'Toggle sidebar', group: 'Actions', shortcut: '⌘B', keywords: ['hide', 'show'], run: toggleSidebar },
  { id: 'app.home', label: 'Home', group: 'Go to', keywords: ['start'], run: () => showNewWorkspace() },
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
      if (plain && e.code === 'Comma') {
        e.preventDefault()
        openPalette(false)
        showPage('settings')
        return
      }
      const n = digitOf(e)
      if (n !== null) {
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
