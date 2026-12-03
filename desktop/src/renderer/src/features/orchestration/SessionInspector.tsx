// Top-right floating "Session details & relationships" inspector popover:
// 1. Environment & quick open (host, Finder, Cursor/VS Code/Zed, project scripts)
// 2. Git, PR & uncommitted changes (branch switcher, PR status/merge, commit, diff + Review with…)
// 3. Session relationships (upstream parent, handoff trail, supervised child workers)
// 4. Context usage bar (with clean-handoff nudge at high usage)

import {
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  FileDiff,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Laptop,
  MessageSquareDashed,
  Play,
  Plus,
  ShieldCheck,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf, useZh } from '@/i18n'
import { parsePullRequestUrl } from '@aries/core/github'
import { type Agent, isRunning, providerTrailOf, supervisedWorkersOf, type Workspace } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { client, failed, notify, openAgent, useApp } from '@/store/app'
import { showExplorerTab, togglePanel } from '@/store/layout'
import { type PreferredEditor, updateSettings, useSettings } from '@/store/settings'
import { useHosts } from '../hosts/store'
import { Mark } from '../composer/marks'
import { openPullRequestInApp } from '../github/store'
import { totals } from '../review/diff'
import { checkTone, prIsOpen, prTone, scriptsOf } from '../review/git'
import { openDialog, refreshGit, runGit, useReview } from '../review/store'
import { openInBrowser } from '../timeline/store'
import { ProviderStack } from './ProviderStack'
import { ReviewWithButton } from './ReviewWithMenu'
import { useElapsed, workerActivitySummary } from './activity'
import { Spark } from '../shell/StatusMark'
import { applyWorkerChanges, openHandoffDialog, openSideChatDialog, openWorkerView } from './store'

const EDITOR_LABELS: Record<PreferredEditor, string> = {
  cursor: 'Cursor',
  vscode: 'VS Code',
  zed: 'Zed',
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}m`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

function useHostLabel(): string {
  const conn = useApp((s) => s.conn)
  const hosts = useHosts((s) => s.state)
  const named = hosts ? [...hosts.spaces, ...hosts.hosts].find((h) => h.current && h.id !== null) : undefined
  return named?.name || (conn.status === 'open' && conn.hostname ? conn.hostname : t('This Mac'))
}

/** Framed list glyph matching the minimalist top-right inspector trigger. */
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

/** One supervised child worker row inside the Summary popover's Session relationships block. */
function InspectorWorkerRow({ parentId, worker: w, onOpen }: { parentId: string; worker: Agent; onOpen: () => void }) {
  const timeline = useApp((s) => s.timelines[w.id])
  const running = isRunning(w)
  const waiting = w.pending.length > 0
  const failedRun = w.status === 'error'
  const activeRun = running && !waiting
  const elapsed = useElapsed(activeRun, w.updatedAt || w.createdAt)
  const activity = activeRun || waiting ? workerActivitySummary(w, timeline?.items) : ''
  const lineage = w.lineage
  const diff = lineage?.diffStat
  const isWt = lineage?.isolation === 'worktree'
  const isRo = lineage?.isolation === 'shared-readonly' || lineage?.role === 'reviewer' || lineage?.role === 'side'
  const canApply =
    isWt &&
    !running &&
    !lineage?.appliedAt &&
    !lineage?.worktreeRemoved &&
    ((diff?.files.length ?? 0) > 0 || (diff?.additions ?? 0) > 0)
  const statusWord = waiting
    ? t('Waiting approval')
    : activeRun
      ? elapsed
        ? `${t('Working')} · ${elapsed}`
        : t('Working')
      : failedRun
        ? t('Failed')
        : lineage?.appliedAt
          ? t('Applied')
          : t('Completed')

  return (
    <div className="group flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-accent/70">
      <button
        type="button"
        onClick={() => {
          onOpen()
          openWorkerView(parentId, w.id)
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
              <CornerDownRight className={cn('size-3.5', waiting && 'text-(--dot-warning)')} />
              <span
                className={cn(
                  'absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-[1.5px] ring-popover',
                  waiting ? 'bg-(--dot-warning)' : failedRun ? 'bg-(--danger)' : 'bg-(--diff-add)',
                )}
              />
            </>
          )}
        </span>
        <span className="mt-0.5 shrink-0">
          <Mark provider={w.provider} size={13} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn('truncate text-[13px] font-medium', activeRun ? 'shimmer-text' : 'text-foreground')}>
            {lineage?.label || conversationTitle(w)}
          </span>
          {activity && <span className="truncate text-[11px] text-muted-foreground">{activity}</span>}
        </span>
        <span className="mt-0.5 flex shrink-0 items-center gap-1 text-[11.5px] text-muted-foreground">
          {activeRun && <Spark size={11} />}
          {!activeRun && isWt && <GitBranch className="size-3 opacity-75" />}
          {!activeRun && isRo && <ShieldCheck className="size-3 text-primary/75" />}
          <span
            className={cn(
              'tabular-nums',
              activeRun && 'font-medium text-primary',
              waiting && 'font-medium text-(--warn)',
              failedRun && 'text-(--danger)',
            )}
          >
            {statusWord}
          </span>
        </span>
      </button>
      {canApply && (
        <button
          type="button"
          onClick={() => void applyWorkerChanges(w, false)}
          className="shrink-0 rounded-md border border-border bg-background px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent"
        >
          {t('Apply')}
        </button>
      )}
    </div>
  )
}

export function SessionInspector({ workspace, agent }: { workspace: Workspace; agent?: Agent }) {
  useZh()
  const [open, setOpen] = useState(false)
  const [editors, setEditors] = useState<PreferredEditor[]>(['cursor', 'vscode', 'zed'])
  const preferredEditor = useSettings((s) => s.preferredEditor)
  const agents = useApp((s) => s.agents)
  const providers = useApp((s) => s.providers)
  const host = useHostLabel()
  const cwd = workspace.directory || agent?.cwd || ''

  const status = useReview((s) => (cwd ? s.status[cwd] : undefined))
  const changes = useReview((s) => (cwd ? s.changes[cwd] : undefined))
  const pr = useReview((s) => (cwd ? s.prs[cwd] : undefined))
  const busy = useReview((s) => (cwd ? s.busy[cwd] : undefined))

  const workers = useMemo(() => (agent ? supervisedWorkersOf(agents, agent.id) : []), [agents, agent])
  const parentAgent = agent?.lineage?.parentAgentId ? agents[agent.lineage.parentAgentId] : undefined
  const trail = useMemo(() => (agent ? providerTrailOf(agent) : []), [agent])
  const scripts = scriptsOf(workspace)

  const needsApproval = workers.some((w) => w.pending.length > 0)
  const anyRunning = workers.some((w) => isRunning(w))
  const unappliedCount = workers.filter(
    (w) =>
      w.lineage?.isolation === 'worktree' &&
      !isRunning(w) &&
      !w.lineage.appliedAt &&
      !w.lineage.worktreeRemoved &&
      ((w.lineage.diffStat?.files.length ?? 0) > 0 || (w.lineage.diffStat?.additions ?? 0) > 0),
  ).length

  useEffect(() => {
    let alive = true
    window.aries
      ?.detectedEditors?.()
      .then((found) => {
        if (alive && found.length) setEditors(found)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (open && cwd) refreshGit(cwd)
  }, [open, cwd])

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
    setOpen(false)
    const parsed = parsePullRequestUrl(pr.url)
    if (parsed) openPullRequestInApp(parsed)
    else void window.aries?.openExternal(pr.url)
  }

  const ctxUsed = agent?.contextUsed ?? 0
  const ctxMax = agent?.contextMax ?? 0
  const ctxPct = ctxMax > 0 ? Math.min(100, Math.max(0, (ctxUsed / ctxMax) * 100)) : 0

  const providerLabel = (id: string) => providers.find((p) => p.id === id)?.label ?? id

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('Summary')}
          title={t('Summary')}
          data-testid="session-inspector-trigger"
          className={cn(
            'no-drag relative flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
            open && 'bg-accent text-foreground',
          )}
        >
          <InspectorGlyph className="size-[17px]" />
          {(needsApproval || anyRunning || unappliedCount > 0) && (
            <span
              className={cn(
                'pointer-events-none absolute top-1 right-1 size-1.5 rounded-full ring-2 ring-background',
                needsApproval ? 'bg-(--dot-warn)' : anyRunning ? 'animate-pulse bg-primary' : 'bg-(--diff-add)',
              )}
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[324px] rounded-2xl border border-border/80 bg-popover p-0 shadow-lg"
        data-testid="session-inspector"
      >
        {/* Card header */}
        <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2">
          <span className="text-[12.5px] font-semibold text-foreground">{t('Summary')}</span>
          {agent && (
            <span className="max-w-44 truncate text-[11.5px] text-muted-foreground">
              {providerLabel(agent.provider)}
            </span>
          )}
        </div>

        {/* 1. Environment, Editor & Project Scripts */}
        <div className="flex flex-col gap-0.5 border-b border-border/70 px-2.5 py-2">
          <div className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-[13px] text-foreground">
            <Laptop className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-medium">{host}</span>
            {cwd && (
              <button
                type="button"
                title={t('Open in Finder')}
                aria-label={t('Open in Finder')}
                onClick={() => void openEditor('finder')}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Folder className="size-4" />
              </button>
            )}
          </div>

          {cwd && (
            <div className="flex h-8 items-center rounded-lg hover:bg-accent/60">
              <button
                type="button"
                onClick={() => void openEditor(activeEditor)}
                className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2 text-left text-[13px] text-foreground"
              >
                <Terminal className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{tf('Open in {}', EDITOR_LABELS[activeEditor])}</span>
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('Choose editor')}
                    className="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                  >
                    <ChevronDown className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  {(['cursor', 'vscode', 'zed'] as PreferredEditor[]).map((ed) => (
                    <DropdownMenuItem key={ed} onSelect={() => void openEditor(ed)}>
                      <span className="flex-1">{tf('Open in {}', EDITOR_LABELS[ed])}</span>
                      {ed === activeEditor && <Check className="size-3.5 text-primary" />}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => void openEditor('finder')}>
                    <Folder className="size-3.5" />
                    {t('Open in Finder')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={copyPath}>
                    <Copy className="size-3.5" />
                    {t('Copy folder path')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}

          {scripts.length > 0 ? (
            scripts.map((s) => (
              <div key={s.name} className="flex h-8 items-center gap-1 rounded-lg px-2 hover:bg-accent/60">
                <button
                  type="button"
                  onClick={() => runScript(workspace.id, s.name, !s.running)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-[13px] text-foreground"
                >
                  {s.running ? (
                    <Square className="size-3.5 shrink-0 text-(--diff-add)" />
                  ) : (
                    <Play className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {s.running ? t('Running') : t('Stopped')}
                  </span>
                </button>
                {s.running && s.url && (
                  <button
                    type="button"
                    title={tf('Open {}', s.url)}
                    onClick={() => {
                      setOpen(false)
                      openInBrowser(s.url as string)
                    }}
                    className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                  >
                    <Globe className="size-3.5" />
                  </button>
                )}
              </div>
            ))
          ) : (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                togglePanel('terminal', 'bottom')
              }}
              className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground hover:bg-accent/60"
            >
              <Plus className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{t('Add project script')}</span>
            </button>
          )}
        </div>

        {/* 2. Git Branch, PR, Commit & Changes */}
        {cwd && status?.isGit !== false && (
          <div className="flex flex-col gap-1 border-b border-border/70 px-2.5 py-2">
            {branch && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  openDialog({ kind: 'branch', cwd })
                }}
                className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground hover:bg-accent/60"
              >
                <GitBranch className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-medium">{branch}</span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            )}

            {pr && (
              <div className="flex flex-col gap-1.5 rounded-lg px-2 py-1.5 hover:bg-accent/40">
                <button type="button" onClick={openPr} className="flex items-start gap-2.5 text-left">
                  <GitPullRequest
                    className={cn(
                      'mt-0.5 size-4 shrink-0',
                      prTone(pr) === 'open'
                        ? 'text-(--diff-add)'
                        : prTone(pr) === 'merged'
                          ? 'text-primary'
                          : 'text-muted-foreground',
                    )}
                  />
                  <span className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-[18px] text-foreground">
                    {pr.title}
                  </span>
                </button>
                <div className="flex items-center gap-2 pl-[26px]">
                  {pr.number && <span className="text-[12px] text-muted-foreground">#{pr.number}</span>}
                  {prCheckTone === 'pass' && <CheckCircle2 className="size-3.5 text-(--diff-add)" />}
                  {prCheckTone === 'pending' && <Clock className="size-3.5 text-(--warn)" />}
                  {prCheckTone === 'fail' && <XCircle className="size-3.5 text-(--danger)" />}
                  <span className="flex-1" />
                  {prIsOpen(pr) ? (
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => {
                        setOpen(false)
                        void runGit(cwd, { kind: 'merge-pr', method: 'squash' })
                      }}
                      className="rounded-md border border-border bg-muted/60 px-2.5 py-0.5 text-[12px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                    >
                      {t('Merge')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={openPr}
                      className="rounded-md border border-border bg-muted/60 px-2.5 py-0.5 text-[12px] font-medium text-foreground transition-colors hover:bg-accent"
                    >
                      {t('Open')}
                    </button>
                  )}
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={!hasDiff || !!busy}
              onClick={() => {
                setOpen(false)
                openDialog({ kind: 'commit', cwd })
              }}
              className="flex h-8 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] text-foreground hover:bg-accent/60 disabled:opacity-45 disabled:hover:bg-transparent"
            >
              <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{t('Commit')}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            </button>

            <div className="flex h-8 items-center gap-1 rounded-lg px-2 hover:bg-accent/60">
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  showExplorerTab('changes')
                }}
                className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-[13px]"
              >
                <FileDiff className="size-4 shrink-0 text-muted-foreground" />
                <span className="shrink-0 text-foreground">{t('Changes')}</span>
                {status?.baseRef && (
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
                    {tf('vs {}', status.baseRef)}
                  </span>
                )}
                {!status?.baseRef && <span className="flex-1" />}
                {hasDiff ? (
                  <span className="shrink-0 font-mono text-[12px] tabular-nums">
                    <span className="text-(--diff-add)">+{diffTotals.additions.toLocaleString()}</span>
                    <span className="ml-1.5 text-(--diff-del)">−{diffTotals.deletions.toLocaleString()}</span>
                  </span>
                ) : (
                  <span className="shrink-0 text-[12px] text-muted-foreground">0</span>
                )}
              </button>
              {hasDiff && <ReviewWithButton workspace={workspace} compact />}
            </div>
          </div>
        )}

        {/* 3. Session Relationships (Upstream, Handoff trail & Supervised Workers) */}
        {agent && (
          <div className="flex flex-col gap-1.5 border-b border-border/70 px-3.5 py-2.5">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-muted-foreground">{t('Session relationships')}</span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  title={t('Handoff to another model…')}
                  aria-label={t('Handoff to another model…')}
                  onClick={() => {
                    setOpen(false)
                    openHandoffDialog(agent)
                  }}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <ArrowRightLeft className="size-3.5" />
                </button>
                <button
                  type="button"
                  title={t('Side chat (/btw)')}
                  aria-label={t('Side chat (/btw)')}
                  onClick={() => {
                    setOpen(false)
                    openSideChatDialog(agent)
                  }}
                  className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <MessageSquareDashed className="size-3.5" />
                </button>
              </div>
            </div>

            {/* Upstream parent conversation (Clean Handoff or Fork) */}
            {parentAgent && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  openAgent(parentAgent.id)
                }}
                className="-mx-1.5 flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-accent/70"
              >
                <CornerUpLeft className="size-3.5 shrink-0 text-muted-foreground" />
                <Mark provider={parentAgent.provider} size={14} />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                  {conversationTitle(parentAgent)}
                </span>
                <span className="shrink-0 text-[11px] text-muted-foreground">{t('From conversation')}</span>
              </button>
            )}

            {/* In-place handoff model trail */}
            {trail.length > 1 && (
              <div className="flex items-center gap-2 rounded-lg bg-muted/45 px-2 py-1.5 text-[12px]">
                <ProviderStack agent={agent} size={13} ringClass="ring-muted" />
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {trail.map((x) => providerLabel(x.provider)).join(' → ')}
                </span>
              </div>
            )}

            {/* Supervised orchestration child workers */}
            {workers.length > 0 && (
              <div className="-mx-1.5 flex flex-col gap-0.5" data-testid="inspector-workers">
                {workers.map((w) => (
                  <InspectorWorkerRow key={w.id} parentId={agent.id} worker={w} onOpen={() => setOpen(false)} />
                ))}
              </div>
            )}

            {/* Empty relationships hint: quick actions */}
            {!parentAgent && trail.length <= 1 && workers.length === 0 && (
              <div className="flex items-center gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    openHandoffDialog(agent)
                  }}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-muted/40 px-2 py-1.5 text-[12px] text-foreground transition-colors hover:bg-accent"
                >
                  <ArrowRightLeft className="size-3.5 text-muted-foreground" />
                  <span className="truncate">{t('Handoff to another model…')}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* 4. Context Usage Bar */}
        {agent && (
          <div className="flex flex-col gap-1.5 px-3.5 py-2.5">
            <div className="flex items-center gap-3">
              <span className="shrink-0 text-[12.5px] text-muted-foreground">{t('Context')}</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    'h-full rounded-full transition-all',
                    ctxPct >= 90 ? 'bg-(--danger)' : ctxPct >= 75 ? 'bg-(--warn)' : 'bg-foreground/55',
                  )}
                  style={{ width: `${ctxMax > 0 ? Math.max(ctxPct, ctxUsed > 0 ? 3 : 0) : 0}%` }}
                />
              </div>
              <span className="shrink-0 font-mono text-[12px] tabular-nums text-foreground">
                {ctxMax > 0 ? `${formatTokens(ctxUsed)} / ${formatTokens(ctxMax)}` : '—'}
              </span>
            </div>
            {ctxPct >= 75 && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  openHandoffDialog(agent, undefined, undefined, 'new_conversation')
                }}
                className="flex items-center justify-end gap-1 text-[11.5px] font-medium text-primary hover:underline"
              >
                <span>{t('High context — hand off cleanly')}</span>
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
