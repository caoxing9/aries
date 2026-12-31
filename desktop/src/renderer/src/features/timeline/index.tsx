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
  icon: <Layers className="size-(--icon-md)" />,
  placement: 'right',
  order: 5,
  component: ArtifactsPanel,
})

registerPanel({
  id: PREVIEW_PANEL,
  label: 'Preview',
  icon: <FileText className="size-(--icon-md)" />,
  placement: 'right',
  order: 10,
  component: PreviewPanel,
  ephemeral: true,
})

registerPanel({
  id: BROWSER_PANEL,
  label: 'Browser',
  icon: <Globe className="size-(--icon-md)" />,
  placement: 'right',
  order: 20,
  component: BrowserPanel,
  tabLabel: BrowserTabLabel,
  multiple: true,
  shortcut: '⇧⌘B',
})

function TimelineOverlays() {
  return (
    <>
      <LinkDialog />
      <ArtifactsViewer />
    </>
  )
}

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

window.aries?.onBrowserNewTab?.(({ url, background }) => openInBrowser(url, { newTab: true, background }))

startFollowing()
