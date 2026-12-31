import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Columns2,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  FileDiff,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  Laptop,
  Layers,
  MessageSquareDashed,
  Play,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { sortSubagents, type Subagent } from '@aries/core/conversation'
import { parsePullRequestUrl } from '@aries/core/github'
import { boardKindLabel } from '@aries/core/text'
import {
  type Agent,
  groupWorkersByPhase,
  hasCleanableWorkerWorktree,
  isRunning,
  isWorkerActionableForApply,
  providerTrailOf,
  isWorkerFailureBreakerTripped,
  supervisedWorkersOf,
  workerOutcome,
  workerUrgencyRank,
  type Workspace,
} from '@aries/core/model'
import {
  childDistinctBadge,
  indexUnifiedChildren,
  nativeAsChild,
  nativeOrigin,
  nativeSubagentSubtitle,
  workerAsChild,
} from '@aries/core/subagents'
import { ChildDisplayTitle, ChildOriginBadge, ChildOriginMark } from './ChildOrigin'
import { isCollaborationPaused } from '@aries/core/attention'
import { conversationTitle } from '@aries/core/sidebar'
import { openFolderLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { client, failed, notify, openAgent, stopAgent, useApp } from '@/store/app'
import { showExplorerTab } from '@/store/layout'
import { type PreferredEditor, updateSettings, useSettings } from '@/store/settings'
import { stopBackground, useConversation } from '../conversation/store'
import { useHosts } from '../hosts/store'
import { Mark } from '../composer/marks'
import { openPullRequestInApp } from '../github/store'
import { totals } from '@aries/core/diffView'
import { checkTone, prIsOpen, prTone, scriptsOf } from '../review/git'
import { openDialog, refreshGit, runGit, useReview } from '../review/store'
import { Spark } from '../shell/StatusMark'
import { openInBrowser } from '../timeline/store'
import { usePages } from '../pages/store'
import { formatElapsed, useElapsed, workerActivitySummary } from './activity'
import { ProviderStack } from './ProviderStack'
import { ReviewChangesButton } from './ReviewWithMenu'
import {
  applyWorkerChanges,
  cleanupSettledWorkers,
  clearBoard,
  deleteBoardItem,
  describeRolePermissions,
  dismissProblem,
  openBoardItemPreview,
  openSideChatDialog,
  openSubagentView,
  openWorkerDiffDialog,
  openWorkersCompare,
  openWorkerView,
  reconcileWorkers,
  resolveShortcutRole,
  resumeCollaboration,
} from './store'
import { type SummaryDisplayMode } from './summaryLayout'

const NO_SUBS: Subagent[] = []

const EDITOR_LABELS: Record<PreferredEditor, string> = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  zed: 'Zed',
}

let editorsCache: PreferredEditor[] | null = null
let editorsPromise: Promise<PreferredEditor[]> | null = null
function loadDetectedEditors(): Promise<PreferredEditor[]> {
  if (editorsCache) return Promise.resolve(editorsCache)
  if (!editorsPromise) {
    editorsPromise = (window.aries?.detectedEditors?.() ?? Promise.resolve([]))
      .then((found) => {
        editorsCache = found.length ? found : ['cursor', 'vscode', 'zed']
        return editorsCache
      })
      .catch(() => ['cursor', 'vscode', 'zed'])
  }
  return editorsPromise
}

function useHostLabel(): string {
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  const named = hosts ? [...hosts.spaces, ...hosts.hosts].find((h) => h.current && h.id !== null) : undefined
  return named?.name || (conn.status === 'open' && conn.hostname ? conn.hostname : t('This Mac'))
}

function InspectorGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <rect x="2.5" y="2.5" width="13" height="13" rx="3" />
      <path d="M5.75 6.5h6.5M5.75 9h6.5M5.75 11.5h4.25" />
    </svg>
  )
}

function runScript(workspaceId: string, name: string, start: boolean) {
  client
    .request(start ? 'workspace.script.start.request' : 'workspace.script.stop.request', {
      workspaceId,
      scriptName: name,
    })
    .catch(failed(start ? tf('Could not start {}', name) : tf('Could not stop {}', name)))
}

function InspectorWorkerRow({
  parentId,
  parent,
  worker: w,
  seq,
  onOpen,
}: {
  parentId: string
  parent?: Agent
  worker: Agent
  seq?: number
  onOpen?: () => void
}) {
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const outcome = workerOutcome(w)
  const failedRun = outcome === 'failed'
  const interruptedRun = outcome === 'interrupted'
  const activeRun = running && !waiting
  const elapsed = useElapsed(activeRun, w.lastUserMessageAt || w.createdAt)
  const activity = useApp((s) =>
    activeRun || waiting || interruptedRun ? workerActivitySummary(w, s.timelines[w.id]?.items) : '',
  )
  const lineage = w.lineage
  const artifacts = lineage?.artifacts ?? []
  const isWt = lineage?.isolation === 'worktree'
  const isIsoDir = lineage?.isolation === 'isolated-dir'
  const actionable = isWorkerActionableForApply(w)
  const canApply = isWt && actionable
  const canCopyArtifacts = isIsoDir && actionable
  const diff = lineage?.diffStat
  const hasDiffNums = !!diff && (diff.additions > 0 || diff.deletions > 0)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const child = workerAsChild(parentId, w, seq)
  const badge = childDistinctBadge(child, parent?.provider, nameFormat)
  const isSettledCalm = !activeRun && !waiting && !interruptedRun && !failedRun && !canApply && !canCopyArtifacts
  const statusWord = waiting
    ? t('Waiting approval')
    : activeRun
      ? elapsed
        ? `${t('Working')} · ${elapsed}`
        : t('Working')
      : failedRun
        ? t('Failed')
        : interruptedRun
          ? t('Interrupted')
          : lineage?.appliedAt
            ? t('Applied')
            : lineage?.settledReason === 'merged'
              ? t('Merged')
              : lineage?.settledAt
                ? t('Settled')
                : isIsoDir && artifacts.length > 0
                  ? tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)
                  : t('Completed')

  return (
    <div className="group flex items-start gap-1.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-accent/70">
      <button
        type="button"
        onClick={() => {
          openWorkerView(parentId, w.id)
          onOpen?.()
        }}
        className="flex min-w-0 flex-1 items-start gap-2 text-left"
      >
        <span className="relative mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {activeRun ? (
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden>
              <path
                d="M 4 2 V 9 Q 4 12 7 12 H 14"
                stroke="color-mix(in srgb, var(--primary) 32%, transparent)"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path
                d="M 4 2 V 9 Q 4 12 7 12 H 14"
                stroke="var(--primary)"
                strokeWidth="1.6"
                strokeLinecap="round"
                className="tree-flow-stroke"
              />
            </svg>
          ) : (
            <>
              <CornerDownRight
                className={cn(
                  'size-(--icon-sm)',
                  (waiting || interruptedRun) && 'text-(--dot-warning)',
                  failedRun && 'text-(--danger)',
                  isSettledCalm && 'opacity-55',
                )}
              />
              {!isSettledCalm && (
                <span
                  className={cn(
                    'absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-[1.5px] ring-popover',
                    waiting || interruptedRun
                      ? 'bg-(--dot-warning)'
                      : failedRun
                        ? 'bg-(--danger)'
                        : 'bg-(--dot-success)',
                  )}
                />
              )}
            </>
          )}
        </span>
        <span className={cn('mt-[3.5px] flex shrink-0 items-center', isSettledCalm && 'opacity-80')}>
          <Mark provider={w.provider} size={14} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <ChildDisplayTitle
              child={child}
              className={cn(
                'text-sm font-medium',
                activeRun ? 'light-sweep-text' : isSettledCalm ? 'text-foreground/75' : 'text-foreground',
              )}
            />
            <ChildOriginBadge badge={badge} />
          </span>
          {activity && (
            <span
              className={cn(
                'truncate text-2xs',
                waiting || interruptedRun ? 'font-medium text-(--warn)' : 'text-muted-foreground',
              )}
              title={activity}
            >
              {activity}
            </span>
          )}
          {activeRun && lineage?.notifyParent === false && (
            <span className="truncate text-2xs text-muted-foreground/80">{t('Manual check')}</span>
          )}
        </span>
        {!canApply && (
          <span className="flex h-5 shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <span
              className={cn(
                'tabular-nums',
                activeRun && 'font-medium text-primary',
                (waiting || interruptedRun) && 'font-medium text-(--warn)',
                failedRun && 'text-(--danger)',
              )}
            >
              {statusWord}
            </span>
          </span>
        )}
      </button>
      {running && (
        <button
          type="button"
          title={t('Stop worker')}
          aria-label={t('Stop worker')}
          onClick={() => stopAgent(w.id)}
          className="-mt-0.5 -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 transition-opacity hover:bg-background hover:text-(--danger) hover:opacity-100"
        >
          <Square className="size-(--icon-xs) fill-current" />
        </button>
      )}
      {canApply && (
        <>
          <button
            type="button"
            title={t('Preview diff')}
            aria-label={t('Preview diff')}
            onClick={() => {
              openWorkerDiffDialog(w)
              onOpen?.()
            }}
            className="-mt-0.5 flex h-6 shrink-0 items-center gap-1 rounded-md border border-border bg-background px-1.5 font-mono text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {hasDiffNums && diff ? (
              <>
                <span className="text-success">+{diff.additions}</span>
                <span className="text-destructive">−{diff.deletions}</span>
              </>
            ) : (
              <FileDiff className="size-(--icon-sm)" />
            )}
          </button>
          <button
            type="button"
            onClick={() => void applyWorkerChanges(w, false)}
            className="-mt-0.5 h-6 shrink-0 rounded-md border border-primary/30 bg-primary/10 px-2 text-xs font-medium text-primary hover:bg-primary/15"
          >
            {t('Apply')}
          </button>
        </>
      )}
      {canCopyArtifacts && (
        <button
          type="button"
          onClick={() => void applyWorkerChanges(w, false)}
          className="-mt-0.5 h-6 shrink-0 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent"
        >
          {t('Copy')}
        </button>
      )}
    </div>
  )
}

function InspectorNativeSubagentRow({
  parentId,
  parentProvider,
  sub,
  seq,
  onOpen,
}: {
  parentId: string
  parentProvider: string
  sub: Subagent
  seq?: number
  onOpen?: () => void
}) {
  const running = sub.status === 'running'
  const failedRun = sub.status === 'failed'
  const stoppedRun = sub.status === 'canceled'
  const isSettledCalm = !running && !failedRun
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const detail = nativeSubagentSubtitle(sub)
  const origin = nativeOrigin(sub)
  const child = nativeAsChild(parentId, sub, parentProvider, seq)
  const badge = childDistinctBadge(child, parentProvider, nameFormat)
  const subtitle = detail || (sub.swarmTitle ?? '')
  const statusWord = running ? t('Working') : failedRun ? t('Failed') : stoppedRun ? t('Stopped') : t('Completed')

  return (
    <div className="group flex items-start gap-1.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-accent/70">
      <button
        type="button"
        onClick={() => {
          openSubagentView(parentId, sub.id)
          onOpen?.()
        }}
        className="flex min-w-0 flex-1 items-start gap-2 text-left"
      >
        <span className="relative mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {running ? (
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden>
              <path
                d="M 4 2 V 9 Q 4 12 7 12 H 14"
                stroke="color-mix(in srgb, var(--primary) 32%, transparent)"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path
                d="M 4 2 V 9 Q 4 12 7 12 H 14"
                stroke="var(--primary)"
                strokeWidth="1.6"
                strokeLinecap="round"
                className="tree-flow-stroke"
              />
            </svg>
          ) : (
            <>
              <CornerDownRight
                className={cn('size-(--icon-sm)', failedRun && 'text-(--danger)', isSettledCalm && 'opacity-55')}
              />
              {failedRun && (
                <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-(--danger) ring-[1.5px] ring-popover" />
              )}
            </>
          )}
        </span>
        <ChildOriginMark origin={origin} size={14} className={cn('mt-[3.5px]', isSettledCalm && 'opacity-75')} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <ChildDisplayTitle
              child={child}
              className={cn(
                'text-sm font-medium',
                running ? 'light-sweep-text' : isSettledCalm ? 'text-foreground/75' : 'text-foreground',
              )}
            />
            <ChildOriginBadge badge={badge} />
          </span>
          {subtitle && (
            <span className="truncate text-2xs text-muted-foreground" title={subtitle}>
              {subtitle}
            </span>
          )}
        </span>
        <span className="flex h-5 shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <span className={cn('tabular-nums', running && 'font-medium text-primary', failedRun && 'text-(--danger)')}>
            {statusWord}
          </span>
        </span>
      </button>
      {running && sub.stopToken && (
        <button
          type="button"
          title={t('Stop sub-agent')}
          aria-label={t('Stop sub-agent')}
          onClick={() => stopBackground(parentId, sub.id, sub.stopToken!)}
          className="-mt-0.5 -mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 transition-opacity hover:bg-background hover:text-(--danger) hover:opacity-100"
        >
          <Square className="size-(--icon-xs) fill-current" />
        </button>
      )}
    </div>
  )
}

function SessionInspectorBody({
  workspace,
  agent,
  onOverlayNavigate,
}: {
  workspace: Workspace
  agent?: Agent
  onOverlayNavigate?: () => void
}) {
  const [editors, setEditors] = useState<PreferredEditor[]>(() => editorsCache ?? ['cursor', 'vscode', 'zed'])
  const [confirmClearBoard, setConfirmClearBoard] = useState(false)
  const [deletingItemId, setDeletingItemId] = useState<string | null>(null)
  const [clearingBoard, setClearingBoard] = useState(false)
  const [showAllWorkers, setShowAllWorkers] = useState(false)
  const [collapsedPhases, setCollapsedPhases] = useState<Record<string, boolean>>({})
  const [cleaningSettled, setCleaningSettled] = useState(false)
  const [confirmDismissPaused, setConfirmDismissPaused] = useState(false)
  const preferredEditor = useSettings((s) => s.preferredEditor)
  const agents = useApp((s) => s.agents)
  const boards = useApp((s) => s.boards)
  const providers = useApp((s) => s.providers)
  const host = useHostLabel()
  const cwd = workspace.directory || agent?.cwd || ''

  const status = useReview((s) => (cwd ? s.status[cwd] : undefined))
  const changes = useReview((s) => (cwd ? s.changes[cwd] : undefined))
  const pr = useReview((s) => (cwd ? s.prs[cwd] : undefined))
  const busy = useReview((s) => (cwd ? s.busy[cwd] : undefined))

  const workers = useMemo(() => (agent ? supervisedWorkersOf(agents, agent.id) : []), [agents, agent])
  const rootBoardId = agent?.lineage?.rootAgentId || agent?.id
  const board = rootBoardId ? boards[rootBoardId] : undefined
  const boardItems = useMemo(() => (board ? [...board.items].slice(-8).reverse() : []), [board])
  const rawSubs = useConversation((s) => (agent ? (s.subagents[agent.id] ?? NO_SUBS) : NO_SUBS))
  const subs = useMemo(() => sortSubagents(rawSubs), [rawSubs])
  const seqMap = useMemo(() => indexUnifiedChildren(workers, rawSubs), [workers, rawSubs])
  const parentAgent = agent?.lineage?.parentAgentId ? agents[agent.lineage.parentAgentId] : undefined
  const trail = useMemo(() => (agent ? providerTrailOf(agent) : []), [agent])
  const scripts = scriptsOf(workspace)
  const activeNotifyingWorkers = workers.filter((w) => isRunning(w) && w.lineage?.notifyParent).length
  const pendingInbox = agent?.pendingInboxCount ?? 0
  const paused = agent ? isCollaborationPaused(agent) : false
  const orchStatsSummary = useMemo(() => {
    const stats = agent?.orchStats
    if (!stats || stats.totalWorkers <= 0) return ''
    const parts: string[] = [tf(stats.totalWorkers === 1 ? '{} worker' : '{} workers', stats.totalWorkers)]
    if (stats.activeWorkers > 0) parts.push(tf('{} running', stats.activeWorkers))
    if (stats.totalDurationMs && stats.totalDurationMs >= 1000) parts.push(formatElapsed(stats.totalDurationMs))
    if (stats.totalCostUsd !== undefined && stats.totalCostUsd > 0) {
      parts.push(stats.totalCostUsd < 0.01 ? '<$0.01' : `$${stats.totalCostUsd.toFixed(2)}`)
    }
    return parts.join(' · ')
  }, [agent?.orchStats])

  useEffect(() => {
    setConfirmClearBoard(false)
  }, [agent?.id, boardItems.length])

  useEffect(() => {
    setConfirmDismissPaused(false)
  }, [agent?.id, pendingInbox])

  useEffect(() => {
    let alive = true
    void loadDetectedEditors().then((found) => {
      if (alive && found.length) setEditors(found)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (cwd) refreshGit(cwd)
  }, [cwd])

  const unsettledWtCount = useMemo(
    () =>
      workers.filter(
        (w) =>
          !isRunning(w) &&
          w.lineage?.isolation === 'worktree' &&
          !w.lineage.appliedAt &&
          !w.lineage.settledAt &&
          !w.lineage.worktreeRemoved,
      ).length,
    [workers],
  )
  useEffect(() => {
    if (agent?.id && unsettledWtCount > 0) void reconcileWorkers(agent.id)
  }, [agent?.id, unsettledWtCount])

  useEffect(() => {
    setShowAllWorkers(false)
    setCollapsedPhases({})
  }, [agent?.id])

  const cleanableCount = useMemo(() => workers.filter(hasCleanableWorkerWorktree).length, [workers])
  const workerPhases = useMemo(() => {
    const phases = groupWorkersByPhase(workers)
    return [...phases].sort((a, b) => {
      const pa = a.running ? 0 : a.failedCount > 0 || a.interruptedCount > 0 ? 1 : 2
      const pb = b.running ? 0 : b.failedCount > 0 || b.interruptedCount > 0 ? 1 : 2
      if (pa !== pb) return pa - pb
      return a.createdAt.localeCompare(b.createdAt)
    })
  }, [workers])

  const activeEditor: PreferredEditor = editors.includes(preferredEditor) ? preferredEditor : (editors[0] ?? 'cursor')
  const openEditor = async (editor: PreferredEditor | 'finder') => {
    if (!cwd) return
    if (editor !== 'finder') updateSettings({ preferredEditor: editor })
    if (window.aries?.openInEditor) {
      const ok = await window.aries.openInEditor(cwd, editor)
      if (!ok) {
        notify(
          editor === 'finder' ? t('Could not open folder') : tf('Could not open in {}', EDITOR_LABELS[editor]),
          'error',
        )
      }
    } else if (editor === 'finder') {
      await window.aries?.revealPath(cwd)
    }
  }

  const copyPath = () => {
    if (!cwd) return
    void navigator.clipboard.writeText(cwd)
    notify(t('Path copied'))
  }

  const diffTotals = changes?.files.length
    ? totals(changes.files)
    : { additions: workspace.additions ?? 0, deletions: workspace.deletions ?? 0 }
  const hasDiff = diffTotals.additions > 0 || diffTotals.deletions > 0 || status?.dirty
  const branch = status?.branch || workspace.branch

  const prCheckTone = useMemo(() => {
    if (!pr?.checks.length) return null
    const tones = pr.checks.map((c) => checkTone(c.status))
    if (tones.includes('fail')) return 'fail'
    if (tones.includes('pending')) return 'pending'
    return 'pass'
  }, [pr])

  const openPr = () => {
    if (!pr?.url) return
    const parsed = parsePullRequestUrl(pr.url)
    if (parsed) openPullRequestInApp(parsed)
    else void window.aries?.openExternal(pr.url)
    onOverlayNavigate?.()
  }

  const diagnostics = usePages((s) => s.diagnostics)
  const btwBinding = resolveShortcutRole(providers, 'btw', diagnostics)
  const btwPerm = btwBinding.status === 'ready' ? describeRolePermissions(btwBinding.role, btwBinding.provider) : null
  const btwWritable = !!btwPerm && !btwPerm.isReadOnly
  const btwTitle =
    btwBinding.status === 'ready' && btwPerm
      ? tf('Side chat · @{} ({})', btwBinding.role.name, t(btwPerm.modeLabel))
      : t('Side chat · /btw')
  const providerLabel = (id: string) => providers.find((p) => p.id === id)?.label ?? id
  const showGitSection = !!cwd && status?.isGit !== false
  const showRelationships =
    !!agent &&
    (!!(parentAgent && !parentAgent.archived) ||
      trail.length > 1 ||
      workers.length > 0 ||
      subs.length > 0 ||
      boardItems.length > 0 ||
      paused ||
      pendingInbox > 0)

  return (
    <>
      <div
        className={cn(
          'flex flex-col gap-0.5 px-2.5 py-2',
          (showGitSection || showRelationships) && 'border-b border-border/70',
        )}
      >
        <div className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-sm text-foreground">
          <Laptop className="size-(--icon-md) shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium">{host}</span>
          {cwd && (
            <button
              type="button"
              title={openFolderLabel()}
              aria-label={openFolderLabel()}
              onClick={() => void openEditor('finder')}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Folder className="size-(--icon-md)" />
            </button>
          )}
        </div>

        {cwd && (
          <div className="flex h-8 items-center rounded-lg hover:bg-accent/60">
            <button
              type="button"
              onClick={() => void openEditor(activeEditor)}
              className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2 text-left text-sm text-foreground"
            >
              <Terminal className="size-(--icon-md) shrink-0 text-muted-foreground" />
              <span className="truncate">{tf('Open in {}', EDITOR_LABELS[activeEditor])}</span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('Choose editor')}
                  className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                >
                  <ChevronDown className="size-(--icon-sm)" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44" data-summary-portal="true">
                {(['cursor', 'vscode', 'zed'] as PreferredEditor[]).map((ed) => (
                  <DropdownMenuItem key={ed} onSelect={() => void openEditor(ed)}>
                    <span className="flex-1">{tf('Open in {}', EDITOR_LABELS[ed])}</span>
                    {ed === activeEditor && <Check className="size-(--icon-sm) text-primary" />}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => void openEditor('finder')}>
                  <Folder className="size-(--icon-sm)" />
                  {openFolderLabel()}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={copyPath}>
                  <Copy className="size-(--icon-sm)" />
                  {t('Copy folder path')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        {scripts.map((s) => (
          <div key={s.name} className="flex h-8 items-center gap-1 rounded-lg px-2 hover:bg-accent/60">
            <button
              type="button"
              onClick={() => runScript(workspace.id, s.name, !s.running)}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-sm text-foreground"
            >
              {s.running ? (
                <Square className="size-(--icon-sm) shrink-0 text-success" />
              ) : (
                <Play className="size-(--icon-sm) shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <span className="shrink-0 text-2xs text-muted-foreground">{s.running ? t('Running') : t('Stopped')}</span>
            </button>
            {s.running && s.url && (
              <button
                type="button"
                title={tf('Open {}', s.url)}
                onClick={() => openInBrowser(s.url as string)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
              >
                <Globe className="size-(--icon-sm)" />
              </button>
            )}
          </div>
        ))}
      </div>

      {showGitSection && (
        <div className={cn('flex flex-col gap-1 px-2.5 py-2', showRelationships && 'border-b border-border/70')}>
          {branch && (
            <button
              type="button"
              onClick={() => {
                openDialog({ kind: 'branch', cwd })
                onOverlayNavigate?.()
              }}
              className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground hover:bg-accent/60"
            >
              <GitBranch className="size-(--icon-md) shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-medium">{branch}</span>
              <ChevronDown className="size-(--icon-sm) shrink-0 text-muted-foreground" />
            </button>
          )}

          {pr && (
            <div className="flex flex-col gap-1.5 rounded-lg px-2 py-1.5 hover:bg-accent/40">
              <button type="button" onClick={openPr} className="flex items-start gap-2.5 text-left">
                <GitPullRequest
                  className={cn(
                    'mt-0.5 size-(--icon-md) shrink-0',
                    prTone(pr) === 'open'
                      ? 'text-success'
                      : prTone(pr) === 'merged'
                        ? 'text-primary'
                        : 'text-muted-foreground',
                  )}
                />
                <span className="line-clamp-2 min-w-0 flex-1 text-sm text-foreground">{pr.title}</span>
              </button>
              <div className="flex items-center gap-2 pl-[26px]">
                {pr.number && <span className="text-xs text-muted-foreground">#{pr.number}</span>}
                {prCheckTone === 'pass' && <CheckCircle2 className="size-(--icon-sm) text-success" />}
                {prCheckTone === 'pending' && <Clock className="size-(--icon-sm) text-(--warn)" />}
                {prCheckTone === 'fail' && <XCircle className="size-(--icon-sm) text-(--danger)" />}
                <span className="flex-1" />
                {prIsOpen(pr) ? (
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => void runGit(cwd, { kind: 'merge-pr', method: 'squash' })}
                    className="rounded-md border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    {t('Merge')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={openPr}
                    className="rounded-md border border-border bg-muted/60 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                  >
                    {t('Open')}
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex h-8 items-center gap-1 rounded-lg px-2 hover:bg-accent/60">
            <button
              type="button"
              onClick={() => {
                showExplorerTab('changes')
                onOverlayNavigate?.()
              }}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-sm"
            >
              <FileDiff className="size-(--icon-md) shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-foreground">{t('Changes')}</span>
              {status?.baseRef && (
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  {tf('vs {}', status.baseRef)}
                </span>
              )}
              {!status?.baseRef && <span className="flex-1" />}
              {hasDiff ? (
                <span className="shrink-0 font-mono text-xs tabular-nums">
                  <span className="text-success">+{diffTotals.additions.toLocaleString()}</span>
                  <span className="ml-1.5 text-destructive">−{diffTotals.deletions.toLocaleString()}</span>
                </span>
              ) : (
                <span className="shrink-0 text-xs text-muted-foreground">0</span>
              )}
            </button>
            {hasDiff && <ReviewChangesButton workspace={workspace} compact onStarted={onOverlayNavigate} />}
          </div>
        </div>
      )}

      {showRelationships && agent && (
        <div className="flex flex-col gap-1.5 px-3.5 py-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              {workers.length + subs.length > 0
                ? tf('Sub-agents · {}', workers.length + subs.length)
                : t('Session relationships')}
            </span>
            <div className="flex items-center gap-1">
              {workers.length >= 2 && (
                <button
                  type="button"
                  title={t('Compare workers')}
                  aria-label={t('Compare')}
                  data-testid="inspector-compare-btn"
                  onClick={() => {
                    openWorkersCompare(agent.id)
                    onOverlayNavigate?.()
                  }}
                  className="mr-0.5 flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent"
                >
                  <Columns2 className="size-(--icon-sm) text-primary" />
                  <span>{t('Compare')}</span>
                </button>
              )}
              <button
                type="button"
                title={btwTitle}
                aria-label={btwTitle}
                onClick={() => {
                  openSideChatDialog(agent)
                  onOverlayNavigate?.()
                }}
                className={cn(
                  'flex size-7 items-center justify-center rounded-md hover:bg-accent',
                  btwWritable ? 'text-warning hover:text-warning' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <MessageSquareDashed className="size-(--icon-md)" />
              </button>
            </div>
          </div>

          {parentAgent && !parentAgent.archived && (
            <button
              type="button"
              onClick={() => {
                openAgent(parentAgent.id)
                onOverlayNavigate?.()
              }}
              className="-mx-1.5 flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-accent/70"
            >
              <CornerUpLeft className="size-(--icon-sm) shrink-0 text-muted-foreground" />
              <Mark provider={parentAgent.provider} size={14} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {conversationTitle(parentAgent)}
              </span>
              <span className="shrink-0 text-2xs text-muted-foreground">{t('From conversation')}</span>
            </button>
          )}

          {trail.length > 1 && (
            <div className="flex items-center gap-2 rounded-lg bg-muted/45 px-2 py-1.5 text-xs">
              <ProviderStack agent={agent} size={14} ringClass="ring-muted" />
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {trail.map((x) => providerLabel(x.provider)).join(' → ')}
              </span>
            </div>
          )}

          {paused && (
            <div
              className="flex items-center gap-2 rounded-lg border border-(--dot-warning)/40 bg-(--warn)/8 px-2 py-1.5 text-xs"
              data-testid="inspector-collaboration-paused"
            >
              <AlertTriangle className="size-(--icon-sm) shrink-0 text-(--warn)" />
              <span className="min-w-0 flex-1 truncate text-foreground">
                {pendingInbox > 0
                  ? tf(pendingInbox === 1 ? '{} result queued' : '{} results queued', pendingInbox)
                  : isWorkerFailureBreakerTripped(agent)
                    ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
                    : t('Worker collaboration paused after stop')}
              </span>
              <button
                type="button"
                onClick={() => void resumeCollaboration(agent.id)}
                className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-2xs font-medium text-foreground hover:bg-accent"
              >
                <Play className="size-2.5" />
                {t('Resume')}
              </button>
              {confirmDismissPaused && pendingInbox > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDismissPaused(false)
                    void dismissProblem(agent.id)
                  }}
                  className="shrink-0 rounded-md bg-(--danger) px-1.5 py-0.5 text-2xs font-medium text-white hover:opacity-90"
                >
                  {t('Discard')}
                </button>
              ) : (
                <button
                  type="button"
                  title={pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
                  aria-label={pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
                  onClick={() => {
                    if (pendingInbox > 0) setConfirmDismissPaused(true)
                    else void dismissProblem(agent.id)
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-(--icon-xs)" />
                </button>
              )}
            </div>
          )}
          {!paused && activeNotifyingWorkers > 0 && (
            <div
              className="flex items-center gap-2 rounded-lg border border-primary/15 bg-primary/6 px-2 py-1.5 text-xs"
              data-testid="inspector-waiting-workers"
            >
              <Spark size={12} />
              <span className="min-w-0 flex-1 truncate font-medium text-primary">
                {tf(
                  activeNotifyingWorkers === 1 ? 'Waiting on {} subtask' : 'Waiting on {} subtasks',
                  activeNotifyingWorkers,
                )}
              </span>
              {pendingInbox > 0 && (
                <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                  {tf('{} queued', pendingInbox)}
                </span>
              )}
            </div>
          )}
          {!paused && activeNotifyingWorkers === 0 && pendingInbox > 0 && (
            <div
              className="flex items-center gap-2 rounded-lg border border-primary/20 bg-primary/6 px-2 py-1.5 text-xs"
              data-testid="inspector-pending-inbox"
            >
              <Spark size={12} />
              <span className="min-w-0 flex-1 truncate text-foreground">
                {tf(
                  pendingInbox === 1
                    ? '{} subtask finished, awaiting summary'
                    : '{} subtasks finished, awaiting summary',
                  pendingInbox,
                )}
              </span>
              <button
                type="button"
                onClick={() => void resumeCollaboration(agent.id)}
                className="flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-2xs font-medium text-foreground hover:bg-accent"
              >
                <Play className="size-2.5" />
                {t('Summarize now')}
              </button>
            </div>
          )}

          {(workers.length > 0 || subs.length > 0) && (
            <div className="-mx-1.5 flex flex-col gap-1" data-testid="inspector-workers">
              {cleanableCount > 0 && (
                <div className="flex items-center justify-between px-1.5 pb-0.5">
                  <span className="text-2xs text-muted-foreground">
                    {tf(cleanableCount === 1 ? '{} worktree settled' : '{} worktrees settled', cleanableCount)}
                  </span>
                  <button
                    type="button"
                    disabled={cleaningSettled}
                    onClick={async () => {
                      setCleaningSettled(true)
                      await cleanupSettledWorkers(agent.id)
                      setCleaningSettled(false)
                    }}
                    className="rounded-md border border-border bg-background px-2 py-0.5 text-2xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
                    data-testid="inspector-cleanup-settled-btn"
                  >
                    {t('Clean up settled')}
                  </button>
                </div>
              )}
              {(() => {
                const INITIAL_CAP = 6
                const prioritySubs = subs.filter((s) => s.status === 'running' || s.status === 'failed')
                const calmSubs = subs.filter((s) => s.status !== 'running' && s.status !== 'failed')
                const totalPriority = workers.filter((w) => workerUrgencyRank(w) < 5).length + prioritySubs.length
                let calmBudget = showAllWorkers ? Number.POSITIVE_INFINITY : Math.max(0, INITIAL_CAP - totalPriority)
                let hiddenCount = 0
                const blocks = workerPhases.map((phase) => {
                  const multi = phase.workers.length > 1 || !!phase.wakeGroupId
                  const open =
                    collapsedPhases[phase.id] ??
                    (phase.running ||
                      phase.interruptedCount > 0 ||
                      phase.failedCount > 0 ||
                      !multi ||
                      workerPhases.length <= 2)
                  const slice: Agent[] = []
                  if (open) {
                    for (const w of phase.workers) {
                      if (workerUrgencyRank(w) < 5) {
                        slice.push(w)
                      } else if (calmBudget > 0) {
                        slice.push(w)
                        calmBudget--
                      } else {
                        hiddenCount++
                      }
                    }
                  }
                  if (!multi) {
                    return slice.map((w) => (
                      <InspectorWorkerRow
                        key={w.id}
                        parentId={agent.id}
                        parent={agent}
                        worker={w}
                        seq={seqMap.get(`worker:${w.id}`)}
                        onOpen={onOverlayNavigate}
                      />
                    ))
                  }
                  const settledInPhase = phase.doneCount + phase.interruptedCount + phase.failedCount
                  return (
                    <div key={phase.id} className="flex flex-col gap-0.5">
                      <button
                        type="button"
                        onClick={() => setCollapsedPhases((prev) => ({ ...prev, [phase.id]: !open }))}
                        className="flex h-6 items-center gap-1.5 rounded-md px-1.5 text-left text-2xs font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                      >
                        <ChevronDown
                          className={cn('size-(--icon-xs) shrink-0 transition-transform', !open && '-rotate-90')}
                        />
                        <span className="min-w-0 flex-1 truncate">{phase.label}</span>
                        {phase.interruptedCount > 0 && (
                          <span className="shrink-0 text-2xs text-(--warn)">
                            {tf('{} interrupted', phase.interruptedCount)}
                          </span>
                        )}
                        <span className="shrink-0 tabular-nums opacity-75">
                          {settledInPhase}/{phase.workers.length}
                        </span>
                      </button>
                      {open && slice.length > 0 && (
                        <div className="flex flex-col gap-0.5 pl-2">
                          {slice.map((w) => (
                            <InspectorWorkerRow
                              key={w.id}
                              parentId={agent.id}
                              parent={agent}
                              worker={w}
                              seq={seqMap.get(`worker:${w.id}`)}
                              onOpen={onOverlayNavigate}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })
                const shownCalmSubs: Subagent[] = []
                for (const sub of calmSubs) {
                  if (calmBudget > 0) {
                    shownCalmSubs.push(sub)
                    calmBudget--
                  } else {
                    hiddenCount++
                  }
                }
                const totalChildren = workers.length + subs.length
                return (
                  <>
                    {prioritySubs.map((sub) => (
                      <InspectorNativeSubagentRow
                        key={`sub:${sub.id}`}
                        parentId={agent.id}
                        parentProvider={agent.provider}
                        sub={sub}
                        seq={seqMap.get(`native:${sub.id}`)}
                        onOpen={onOverlayNavigate}
                      />
                    ))}
                    {blocks}
                    {shownCalmSubs.map((sub) => (
                      <InspectorNativeSubagentRow
                        key={`sub:${sub.id}`}
                        parentId={agent.id}
                        parentProvider={agent.provider}
                        sub={sub}
                        seq={seqMap.get(`native:${sub.id}`)}
                        onOpen={onOverlayNavigate}
                      />
                    ))}
                    {(hiddenCount > 0 || (showAllWorkers && totalChildren > INITIAL_CAP)) && (
                      <button
                        type="button"
                        onClick={() => setShowAllWorkers((v) => !v)}
                        className="mt-0.5 h-6 self-start rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                      >
                        {showAllWorkers ? t('Show less') : tf('Show {} more', hiddenCount)}
                      </button>
                    )}
                  </>
                )
              })()}
            </div>
          )}
          {orchStatsSummary && (
            <div
              data-testid="inspector-orch-stats"
              className="flex items-center justify-between px-0.5 pt-0.5 text-2xs text-muted-foreground tabular-nums"
            >
              <span className="truncate">{orchStatsSummary}</span>
            </div>
          )}

          {board && boardItems.length > 0 && (
            <div className="mt-1 flex flex-col gap-1 border-t border-border/60 pt-2" data-testid="inspector-board">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Layers className="size-(--icon-sm) text-primary/80" />
                  {t('Shared notes')}
                  <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                    {board.items.length}
                  </span>
                </span>
                {confirmClearBoard ? (
                  <span className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={clearingBoard}
                      onClick={() => {
                        setClearingBoard(true)
                        void clearBoard(board.id).finally(() => {
                          setClearingBoard(false)
                          setConfirmClearBoard(false)
                        })
                      }}
                      data-testid="inspector-board-clear-confirm"
                      className="rounded-md bg-(--danger)/12 px-1.5 py-0.5 text-2xs font-medium text-(--danger) hover:bg-(--danger)/20"
                    >
                      {t('Confirm clear')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearBoard(false)}
                      className="rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {t('Cancel')}
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClearBoard(true)}
                    data-testid="inspector-board-clear"
                    className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-(--danger)"
                  >
                    <Trash2 className="size-(--icon-xs)" />
                    {t('Clear')}
                  </button>
                )}
              </div>
              <p className="text-2xs text-muted-foreground/80">
                {t('AI-maintained notes · click to edit or remove off-track items')}
              </p>
              <div className="-mx-1.5 flex flex-col gap-0.5">
                {boardItems.map((item) => (
                  <div
                    key={item.id}
                    className="group flex items-start gap-1 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-accent/70"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        openBoardItemPreview(board.id, item)
                        onOverlayNavigate?.()
                      }}
                      className="flex min-w-0 flex-1 items-start gap-2 text-left"
                    >
                      <span className="mt-0.5 shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                        {boardKindLabel(item.kind)}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium text-foreground">{item.title}</span>
                        {item.summary && (
                          <span className="truncate text-2xs text-muted-foreground">{item.summary}</span>
                        )}
                      </span>
                      {item.provider && (
                        <span className="mt-[3px] flex shrink-0 items-center">
                          <Mark provider={item.provider} size={12} />
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={deletingItemId === item.id}
                      title={t('Remove')}
                      aria-label={t('Remove')}
                      data-testid={`board-item-delete-${item.id}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        setDeletingItemId(item.id)
                        void deleteBoardItem(board.id, item.id).finally(() => setDeletingItemId(null))
                      }}
                      className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-55 transition-all hover:bg-background hover:text-(--danger) hover:opacity-100 group-hover:opacity-100"
                    >
                      <X className="size-(--icon-xs)" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}

const triggerSummaryCache = new WeakMap<Record<string, Agent>, Map<string, string>>()

function triggerWorkerSummary(agents: Record<string, Agent>, agentId: string): string {
  let byAgent = triggerSummaryCache.get(agents)
  if (!byAgent) {
    byAgent = new Map()
    triggerSummaryCache.set(agents, byAgent)
  }
  const hit = byAgent.get(agentId)
  if (hit !== undefined) return hit
  const self = agents[agentId]
  const paused = self ? isCollaborationPaused(self) : false
  const pendingInbox = self?.pendingInboxCount ?? 0
  let needs = 0
  let running = 0
  let ready = 0
  for (const a of supervisedWorkersOf(agents, agentId)) {
    if (a.pending.length > 0) needs++
    if (isRunning(a)) running++
    else if (isWorkerActionableForApply(a)) {
      ready++
    }
  }
  const summary = `${paused ? 1 : 0}:${needs}:${running}:${pendingInbox}:${ready}`
  byAgent.set(agentId, summary)
  return summary
}

function countRunningSubagents(list: Subagent[]): number {
  let count = 0
  for (let i = 0; i < list.length; i++) {
    if (list[i].status === 'running') count++
  }
  return count
}

export function SessionInspectorTrigger({
  agent,
  open,
  onToggle,
  triggerRef,
}: {
  agent?: Agent
  open: boolean
  onToggle: () => void
  triggerRef?: RefObject<HTMLButtonElement | null>
}) {
  useZh()
  const agentId = agent?.id

  const workerSummary = useApp((s): string => (agentId ? triggerWorkerSummary(s.agents, agentId) : ''))
  const runningSubs = useConversation((s) => (agentId ? countRunningSubagents(s.subagents[agentId] ?? NO_SUBS) : 0))

  const [pausedFlag, needsCount, runningWorkers, pendingInbox, readyCount] = workerSummary
    ? workerSummary.split(':').map(Number)
    : [0, 0, 0, 0, 0]
  const paused = pausedFlag === 1
  const runningTotal = runningWorkers + runningSubs
  const hasWarn = needsCount > 0 || paused
  const compactPill = hasWarn || runningTotal > 0 || pendingInbox > 0
  const tooltip = hasWarn
    ? paused
      ? t('Worker collaboration paused after stop')
      : tf('{} needs you', needsCount)
    : runningTotal > 0
      ? tf('{} running', runningTotal)
      : pendingInbox > 0
        ? tf(pendingInbox === 1 ? '{} result queued' : '{} results queued', pendingInbox)
        : t('Summary')

  return (
    <button
      ref={triggerRef}
      type="button"
      aria-label={t('Summary')}
      title={tooltip}
      aria-pressed={open}
      data-testid="session-inspector-trigger"
      onClick={onToggle}
      className={cn(
        'no-drag relative flex h-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
        compactPill ? 'gap-1.5 px-2' : 'w-7',
        open && 'bg-accent text-foreground',
        !open && runningTotal > 0 && !hasWarn && 'bg-primary/8 text-primary hover:bg-primary/14 hover:text-primary',
        !open && hasWarn && 'bg-(--warn)/10 text-(--warn) hover:bg-(--warn)/16',
      )}
    >
      <InspectorGlyph className="size-(--icon-lg) shrink-0" />
      {hasWarn ? (
        <span className="flex items-center gap-1 text-2xs font-medium tabular-nums">
          <span className="size-1.5 rounded-full bg-(--dot-warning)" />
          <span>{needsCount || pendingInbox || '!'}</span>
        </span>
      ) : runningTotal > 0 ? (
        <span className="flex items-center gap-1 text-2xs font-medium tabular-nums">
          <Spark size={12} />
          <span>{runningTotal}</span>
        </span>
      ) : pendingInbox > 0 ? (
        <span className="text-2xs font-medium text-primary tabular-nums">{pendingInbox}</span>
      ) : readyCount > 0 ? (
        <span className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-(--dot-success) ring-2 ring-background" />
      ) : null}
    </button>
  )
}

export function SessionInspectorCard({
  workspace,
  agent,
  mode,
  triggerRef,
  onDismissOutside,
}: {
  workspace: Workspace
  agent?: Agent
  mode: SummaryDisplayMode
  triggerRef?: RefObject<HTMLButtonElement | null>
  onDismissOutside: () => void
}) {
  useZh()
  const cardRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (mode !== 'overlay') return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target
      if (!(target instanceof Node)) return
      if (cardRef.current?.contains(target)) return
      if (triggerRef?.current?.contains(target)) return
      const el = target instanceof Element ? target : target.parentElement
      if (el?.closest('[data-summary-portal="true"], [data-slot="resizable-handle"], [role="separator"]')) return
      onDismissOutside()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [mode, triggerRef, onDismissOutside])

  if (mode === 'hidden') return null

  return (
    <aside
      ref={cardRef}
      aria-label={t('Summary')}
      data-testid="session-inspector"
      data-summary-mode={mode}
      className={cn(
        'scroll-thin absolute top-2 right-3 z-30 max-h-[calc(100%-1rem)] w-[372px] max-w-[calc(100%-1.5rem)] overflow-y-auto rounded-2xl bg-popover p-0 text-popover-foreground animate-in fade-in-0 zoom-in-[0.98] duration-150',
        mode === 'pinned'
          ? 'border border-border/80 shadow-sm'
          : 'border border-border shadow-xl ring-1 ring-black/[0.04] dark:ring-white/[0.06]',
      )}
    >
      <SessionInspectorBody
        workspace={workspace}
        agent={agent}
        onOverlayNavigate={mode === 'overlay' ? onDismissOutside : undefined}
      />
    </aside>
  )
}
