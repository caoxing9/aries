// The conversation (`Timeline`), and what it adds to the app: the
// browser beside it and the Artifacts page in the right panel, their
// commands and keys, the dialogs its rows open, and the watch on
// conversations that go on outside Aries.

import { FileText, Globe, Layers } from 'lucide-react'
import { registerCommands, registerHeaderItem, registerPanel } from '@/lib/registry'
import { openAgentId, useApp } from '@/store/app'
import { togglePanel } from '@/store/layout'
import { updateSettings, useSettings } from '@/store/settings'
import { ArtifactsPanel, ArtifactsViewer, BrowserPanel, BrowserTabLabel, LinkDialog, PreviewPanel } from './Panels'
import {
  ARTIFACTS_PANEL,
  BROWSER_PANEL,
  newBrowserTab,
  openInBrowser,
  PREVIEW_PANEL,
  startFollowing,
  toggleBrowser,
} from './store'
import './timeline.css'

registerPanel({
  id: ARTIFACTS_PANEL,
  label: 'Artifacts',
  icon: <Layers className="size-4" />,
  placement: 'right',
  order: 5,
  component: ArtifactsPanel,
})

// A file a reply names, pressed: a tab only while there is one.
registerPanel({
  id: PREVIEW_PANEL,
  label: 'Preview',
  icon: <FileText className="size-4" />,
  placement: 'right',
  order: 10,
  component: PreviewPanel,
  ephemeral: true,
})

registerPanel({
  id: BROWSER_PANEL,
  label: 'Browser',
  icon: <Globe className="size-4" />,
  placement: 'right',
  order: 20,
  component: BrowserPanel,
  tabLabel: BrowserTabLabel,
  multiple: true,
  shortcut: '⇧⌘B',
})

/** What the conversation's rows open over the window. */
function TimelineOverlays() {
  return (
    <>
      <LinkDialog />
      <ArtifactsViewer />
    </>
  )
}

// Not a thing in the header: the dialogs the conversation opens.
registerHeaderItem({ id: 'timeline.overlays', slot: 'actions', order: 1001, component: TimelineOverlays })

const inWorkspace = () => useApp.getState().view.kind === 'workspace'

registerCommands([
  {
    id: 'browser.toggle',
    label: 'Browser',
    group: 'View',
    shortcut: '⇧⌘B',
    keywords: ['web', 'page', 'link'],
    run: toggleBrowser,
    when: inWorkspace,
  },
  {
    id: 'browser.newTab',
    label: 'New browser tab',
    group: 'View',
    keywords: ['web', 'page', 'tab'],
    run: newBrowserTab,
    when: inWorkspace,
  },
  {
    id: 'artifacts.toggle',
    label: 'Artifacts',
    group: 'View',
    keywords: ['files', 'made', 'pictures'],
    run: () => togglePanel(ARTIFACTS_PANEL, 'right'),
    when: () => !!openAgentId(),
  },
  {
    id: 'timeline.tools.full',
    label: 'Tool calls: Full',
    group: 'Conversation',
    keywords: ['steps', 'stream', 'display'],
    run: () => updateSettings({ toolCalls: 'stream' }),
    when: () => useSettings.getState().toolCalls !== 'stream',
  },
  {
    id: 'timeline.tools.quiet',
    label: 'Tool calls: Quiet',
    group: 'Conversation',
    keywords: ['steps', 'fold', 'display'],
    run: () => updateSettings({ toolCalls: 'quiet' }),
    when: () => useSettings.getState().toolCalls === 'stream',
  },
])

// ⇧⌘B, caught before anything focused takes it.
window.addEventListener(
  'keydown',
  (e) => {
    if (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && e.code === 'KeyB' && inWorkspace()) {
      e.preventDefault()
      toggleBrowser()
    }
  },
  true,
)

// A page in a browser tab opened a link in a new window (`target=_blank`, ⌘-click): a new browser tab.
window.aries?.onBrowserNewTab?.(({ url, background }) => openInBrowser(url, { newTab: true, background }))

startFollowing()
