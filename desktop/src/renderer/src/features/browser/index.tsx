// The explorer's Browser page (⇧⌘B): a web page beside the conversation.
// `openInBrowser(url)` (./store) opens a link there.

import { Globe } from 'lucide-react'
import { registerCommands, registerPanel } from '@/lib/registry'
import { useApp } from '@/store/app'
import { openPanel } from '@/store/layout'
import { BrowserPanel } from './BrowserPanel'
import { BROWSER_PANEL, toggleBrowser } from './store'

export { openInBrowser } from './store'

registerPanel({
  id: BROWSER_PANEL,
  label: 'Browser',
  icon: <Globe className="size-4" />,
  placement: 'right',
  order: 30,
  component: BrowserPanel,
  shortcut: '⇧⌘B',
})

const inWorkspace = () => useApp.getState().view.kind === 'workspace'

registerCommands([
  {
    id: 'browser.open',
    label: 'Open browser',
    group: 'Actions',
    shortcut: '⇧⌘B',
    keywords: ['web', 'preview', 'url'],
    run: () => openPanel(BROWSER_PANEL, 'right'),
    when: inWorkspace,
  },
])

// ⇧⌘B shows the page or, shown already, puts it away (as the NSH app's, and Claude's).
window.addEventListener('keydown', (e) => {
  if (!e.metaKey || e.ctrlKey || !e.shiftKey || e.altKey || e.code !== 'KeyB' || e.repeat) return
  if (!inWorkspace()) return
  e.preventDefault()
  toggleBrowser()
})
