// GitHub PR integration for the workspace: the right Explorer's dynamic PR
// panel (compact, beside the conversation) and the full-width PR pane (opened
// as a workspace tab when promoted or on narrow windows).

import { GitPullRequest } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { registerPanel } from '@/lib/registry'
import { showPage, useApp } from '@/store/app'
import { EXPLORER_FITS } from '@/store/layout'
import type { Pane } from '../tabs/store'
import { PullRequest } from './PullRequestView'
import { dockPrToPanel, popPrHistory, PR_PANEL, promotePrToTab, useInbox } from './store'

function useExplorerFits(): boolean {
  const [fits, setFits] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= EXPLORER_FITS))
  useEffect(() => {
    const onResize = () => setFits(window.innerWidth >= EXPLORER_FITS)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return fits
}

function PrTabLabel() {
  const pr = useInbox((st) => st.panelPr)
  return <>{pr ? `#${pr.number}` : t('Pull request')}</>
}

/** The right Explorer's PR panel: compact PR detail beside the conversation, with one-click promote to tab. */
export function PullRequestPanel({ workspace }: { workspace: Workspace }) {
  const pr = useInbox((st) => st.panelPr)
  const hasHistory = useInbox((st) => st.panelHistory.length > 0)
  const activeAgentId = useApp((st) =>
    st.view.kind === 'workspace' && st.view.workspaceId === workspace.id && st.drafting !== workspace.id
      ? st.view.agentId
      : undefined,
  )

  if (!pr) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-12 text-center"
        data-panel-page="pull-request"
      >
        <span className="mb-1 flex size-11 items-center justify-center rounded-full bg-secondary text-muted-foreground">
          <GitPullRequest className="size-5" />
        </span>
        <span className="text-[14px] font-semibold text-foreground">{t('Pull request')}</span>
        <span className="text-[12px] leading-[19px] text-muted-foreground">
          {t('Click a GitHub pull request link in a conversation to inspect it here.')}
        </span>
        <Button size="sm" variant="secondary" className="mt-2" onClick={() => showPage('inbox')}>
          {t('Pull requests')}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-panel-page="pull-request" data-testid="pr-panel">
      <PullRequest
        key={`${pr.repo}#${pr.number}`}
        repo={pr.repo}
        number={pr.number}
        url={pr.url}
        initialTab={pr.tab}
        openedAt={pr.openedAt}
        variant="compact"
        agentId={activeAgentId ?? pr.agentId}
        workspaceId={workspace.id}
        onBack={hasHistory ? popPrHistory : undefined}
        onOpenInTab={(tab) => promotePrToTab(workspace.directory, tab)}
      />
    </div>
  )
}

/** Full-width PR detail shown in a workspace tab (with Split diff and optional dock-back to side panel). */
export function PullRequestPane({ workspace, pane }: { workspace: Workspace; pane: Extract<Pane, { kind: 'pr' }> }) {
  const activeAgentId = useApp((st) =>
    st.view.kind === 'workspace' && st.view.workspaceId === workspace.id && st.drafting !== workspace.id
      ? st.view.agentId
      : undefined,
  )
  const canDock = useExplorerFits()
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-pane="pr">
      <PullRequest
        repo={pane.repo}
        number={pane.number}
        url={pane.url}
        initialTab={pane.tab}
        openedAt={pane.openedAt}
        variant="full"
        agentId={activeAgentId}
        workspaceId={workspace.id}
        onOpenInPanel={
          canDock
            ? (tab) =>
                dockPrToPanel({ repo: pane.repo, number: pane.number, url: pane.url, tab }, workspace.directory, {
                  agentId: activeAgentId,
                  workspaceId: workspace.id,
                })
            : undefined
        }
      />
    </div>
  )
}

registerPanel({
  id: PR_PANEL,
  label: 'Pull request',
  icon: <GitPullRequest className="size-4" />,
  placement: 'right',
  order: 25,
  ephemeral: true,
  tabLabel: PrTabLabel,
  component: PullRequestPanel,
})
