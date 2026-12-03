// GitHub PR integration for the workspace: the right Explorer's PR panel
// (the folder's own pull requests as a list, one of them in compact detail
// beside the conversation) and the full-width PR pane (opened as a workspace
// tab when promoted or on narrow windows).

import { GitPullRequest, RotateCw, User } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Spinner } from '@/components/blocks'
import { t } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { registerPanel } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { EXPLORER_FITS, useLayout } from '@/store/layout'
import { agoLong } from '../pages/dialogLib'
import { inboxOf, type InboxItem } from '../pages/github'
import type { Pane } from '../tabs/store'
import { GithubMark, LabelChip, PullRequest, statusMark } from './PullRequestView'
import {
  closePrInPanel,
  dockPrToPanel,
  popPrHistory,
  PR_PANEL,
  promotePrToTab,
  refreshRepoPrs,
  repoKey,
  setMine,
  showPrInPanel,
  useInbox,
} from './store'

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
  return <>{pr ? `#${pr.number}` : t('Pull requests')}</>
}

const STATE_TABS = [
  ['open', 'Open'],
  ['merged', 'Merged'],
  ['closed', 'Closed'],
  ['all', 'All'],
] as const

function PrRow({ item, onOpen }: { item: InboxItem; onOpen: () => void }) {
  const [glyph, tone] = statusMark(item.state, item.draft)
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-col rounded-md px-2.5 py-2 text-left hover:bg-accent"
      data-testid="repo-pr-row"
    >
      <span className="flex w-full items-center gap-1.5">
        <span className={cn('flex [&_svg]:size-3', tone)}>{glyph}</span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
          #{item.number} · {item.author}
        </span>
        <span className="shrink-0 text-[11.5px] text-muted-foreground/70">{agoLong(item.updatedAt)}</span>
      </span>
      <span className="mt-1 line-clamp-2 w-full text-[13px] font-medium">{item.title}</span>
      {item.labels.length > 0 && (
        <span className="mt-1 flex gap-1">
          {item.labels.slice(0, 3).map((l) => (
            <LabelChip key={l} name={l} />
          ))}
        </span>
      )}
    </button>
  )
}

/** The pull requests of the GitHub repository this workspace's folder pushes to. */
function RepoPullRequests({ workspace, agentId }: { workspace: Workspace; agentId?: string }) {
  const root = workspace.directory
  const [state, setState] = useState<(typeof STATE_TABS)[number][0]>('open')
  const mine = useInbox((st) => st.mine)
  const key = repoKey(root, state, mine)
  const answer = useInbox((st) => st.data[key])
  const loading = useInbox((st) => !!st.loading[key])
  const visible = useLayout((l) => l.explorerTab === PR_PANEL)

  useEffect(() => {
    if (visible) refreshRepoPrs(root, state, mine)
  }, [root, state, mine, visible])

  const value = answer?.ok ? inboxOf(answer.value) : null
  const items = value?.items ?? []
  const repo = value ? Object.keys(value.local)[0] : undefined

  let body: ReactNode
  if (!answer)
    body = (
      <div className="flex justify-center py-8">
        <Spinner className="size-[18px]" />
      </div>
    )
  else if (!answer.ok) body = <p className="px-3 py-2 text-[13px] text-muted-foreground">{t(answer.error)}</p>
  else if (!items.length)
    body = (
      <p className="px-3 py-2 text-[13px] text-muted-foreground">
        {t(mine ? 'No pull requests of yours here' : 'No pull requests here')}
      </p>
    )
  else
    body = (
      <div className="flex flex-col gap-0.5 p-1.5">
        {items.map((item) => (
          <PrRow
            key={item.number}
            item={item}
            onOpen={() =>
              showPrInPanel(
                { repo: item.repo, number: item.number, url: item.url },
                { agentId, workspaceId: workspace.id },
              )
            }
          />
        ))}
      </div>
    )

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-panel-page="pull-requests" data-testid="repo-prs">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-3">
        <GithubMark className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" title={repo}>
          {repo ?? t('Pull requests')}
        </span>
        <button
          type="button"
          aria-label={t('Refresh')}
          title={t('Refresh')}
          onClick={() => refreshRepoPrs(root, state, mine)}
          className="flex size-[26px] items-center justify-center rounded-md hover:bg-accent"
        >
          {loading ? <Spinner className="size-[13px]" /> : <RotateCw className="size-[13px] text-muted-foreground" />}
        </button>
      </div>
      <div className="flex shrink-0 flex-wrap gap-1 px-2 pt-2">
        {STATE_TABS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setState(id)}
            className={cn(
              'h-6 rounded-md px-2 text-[12px] transition-colors hover:bg-accent',
              state === id ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground',
            )}
          >
            {t(label)}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={mine}
          title={t('Only pull requests you opened')}
          onClick={() => setMine(!mine)}
          className={cn(
            'ml-auto flex h-6 items-center gap-1 rounded-md px-2 text-[12px] transition-colors hover:bg-accent',
            mine ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground',
          )}
          data-testid="repo-prs-mine"
        >
          <User className="size-3" />
          {t('Mine')}
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  )
}

/**
 * The right Explorer's PR panel: the folder's pull requests, or one of them in
 * compact detail beside the conversation (Back returns to the list), with
 * one-click promote to tab.
 */
export function PullRequestPanel({ workspace }: { workspace: Workspace }) {
  const pr = useInbox((st) => st.panelPr)
  const hasHistory = useInbox((st) => st.panelHistory.length > 0)
  const activeAgentId = useApp((st) =>
    st.view.kind === 'workspace' && st.view.workspaceId === workspace.id && st.drafting !== workspace.id
      ? st.view.agentId
      : undefined,
  )

  if (!pr) return <RepoPullRequests workspace={workspace} agentId={activeAgentId} />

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
        onBack={hasHistory ? popPrHistory : closePrInPanel}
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
  label: 'Pull requests',
  icon: <GitPullRequest className="size-4" />,
  placement: 'right',
  order: 25,
  tabLabel: PrTabLabel,
  component: PullRequestPanel,
})
