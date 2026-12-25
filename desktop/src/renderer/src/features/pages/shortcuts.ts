import { useEffect } from 'react'
import { type CommandDef, registerCommands, useRegistry } from '@/lib/registry'
import { toggleSidebar } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { newChatHere, showNewWorkspace, showPage } from '@/store/app'
import { openSidebarEntry } from '../Sidebar'
import { chordLabel, digitOf, matches, parseShortcut } from './keys'
import { openPalette, usePages } from './store'

export function newConversation(): void {
  newChatHere()
}

export function openNth(n: number): void {
  openSidebarEntry(n)
}

const CORE = new Set(['palette.open', 'workspace.new', 'conversation.new', 'sidebar.toggle', 'settings.open'])

const SHORTCUT_LIST: [boolean, string, string[]][] = [
  [true, 't', ['terminal.new']],
  [false, 'e', ['explorer.toggle', 'files.toggle']],
  [true, 'f', ['files.show', 'files.toggle']],
  [true, 'b', ['browser.open']],
  [false, 'p', ['review.changed-files', 'changes.find']],
]

registerCommands([
  {
    id: 'palette.open',
    label: 'Command palette',
    group: 'Actions',
    shortcut: '⌘K',
    keywords: ['commands'],
    run: () => openPalette(true),
  },
  {
    id: 'workspace.new',
    label: 'New conversation',
    group: 'Actions',
    shortcut: '⌘N',
    keywords: ['create', 'start'],
    run: () => showNewWorkspace(),
  },
  {
    id: 'conversation.new',
    label: 'New conversation',
    group: 'Actions',
    shortcut: '⌘T',
    keywords: ['chat', 'agent', 'tab'],
    run: newConversation,
  },
  {
    id: 'sidebar.toggle',
    label: 'Toggle sidebar',
    group: 'Actions',
    shortcut: '⌘B',
    keywords: ['hide', 'show'],
    run: toggleSidebar,
  },
  { id: 'app.home', label: 'Home', group: 'Go to', keywords: ['start'], run: () => showNewWorkspace() },
])

let recordingKey = false
export const setRecordingKey = (on: boolean): void => {
  recordingKey = on
}

function runCommand(c: CommandDef): void {
  if (c.when && !c.when()) return
  c.run()
}

export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (recordingKey) return
      const dictation = useSettings.getState().dictationKey
      if (dictation && dictation !== 'Fn' && chordLabel(e) === dictation) {
        const command = useRegistry.getState().commands.find((c) => c.id === 'composer.dictate')
        if (command) {
          e.preventDefault()
          runCommand(command)
          return
        }
      }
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
      if (e.metaKey && !e.ctrlKey && !e.altKey) {
        const bound = SHORTCUT_LIST.find(([shift, k]) => shift === e.shiftKey && k === key)
        const commands = useRegistry.getState().commands
        const command = bound?.[2]
          .map((id) => commands.find((c) => c.id === id))
          .find((c) => !!c && (!c.when || c.when()))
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
      if (n !== null && useSettings.getState().numberShortcuts !== false) {
        e.preventDefault()
        openPalette(false)
        openNth(n)
        return
      }
      const command = useRegistry
        .getState()
        .commands.find(
          (c) => !CORE.has(c.id) && c.shortcut && parseShortcut(c.shortcut) && matches(e, parseShortcut(c.shortcut)!),
        )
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
