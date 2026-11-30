// Git in the workspace header: the branch chip (ahead / behind, and the
// git actions in its menu), the pull request's badge with its checks, and
// the workspace's scripts and services.

import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  Archive,
  ArchiveRestore,
  ChevronDown,
  CircleCheck,
  CircleDot,
  CircleX,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Square,
} from 'lucide-react'
import { useEffect } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Workspace } from '@/lib/model'
import { cn } from '@/lib/utils'
import { client, failed, onServiceEvent } from '@/store/app'
import { type CheckTone, checksSummary, checkTone, type PullRequest, prIsOpen, prTone, scriptsOf } from './git'
import { type GitAction, openDialog, refreshGit, refreshStatus, runGit, useReview } from './store'

/** Keeps the header's git state fresh: on opening, on focus, when the record says the tree moved. */
function useGitRefresh(workspace: Workspace) {
  const cwd = workspace.directory
  useEffect(() => {
    refreshGit(cwd, true)
    const onFocus = () => refreshGit(cwd)
    window.addEventListener('focus', onFocus)
    const off = onServiceEvent('workspace_update', (p) => {
      const w = p.workspace as { id?: string } | undefined
      if (w?.id === workspace.id) refreshStatus(cwd)
    })
    return () => {
      window.removeEventListener('focus', onFocus)
      off()
    }
  }, [cwd, workspace.id])
}

const chip =
  'no-drag inline-flex h-6 max-w-64 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-accent data-[state=open]:text-foreground'

function confirm(cwd: string, action: GitAction, title: string, detail: string, label: string) {
  openDialog({ kind: 'confirm', cwd, action, title, detail, confirm: label })
}

/** The branch, how far it is from its upstream, and git's actions. */
export function BranchMenu({ workspace }: { workspace: Workspace }) {
  useGitRefresh(workspace)
  const cwd = workspace.directory
  const status = useReview((s) => s.status[cwd])
  const pr = useReview((s) => s.prs[cwd])
  const busy = useReview((s) => s.busy[cwd])
  const branch = status?.branch ?? workspace.branch
  if (status && !status.isGit) return null
  if (!branch && !status) return null
  const run = (a: GitAction) => void runGit(cwd, a)
  const base = status?.baseRef?.replace(/^origin\//, '') ?? (workspace.kind === 'worktree' ? 'its base' : undefined)
  const openPr = prIsOpen(pr)
  return (
    <DropdownMenu onOpenChange={(open) => open && refreshStatus(cwd)}>
      <DropdownMenuTrigger asChild>
        <button type="button" className={cn(chip, 'bg-muted font-mono')} title={busy ? `${busy}…` : 'Git'}>
          {busy ? <Loader2 className="size-3 shrink-0 animate-spin" /> : <GitBranch className="size-3 shrink-0" />}
          <span className="truncate">{branch || 'detached'}</span>
          {status?.dirty && <span className="size-1.5 shrink-0 rounded-full bg-warning" title="Uncommitted changes" />}
          {!!status?.ahead && (
            <span className="flex shrink-0 items-center tabular-nums" title={`${status.ahead} to push`}>
              <ArrowUp className="size-3" />
              {status.ahead}
            </span>
          )}
          {!!status?.behind && (
            <span className="flex shrink-0 items-center tabular-nums" title={`${status.behind} to pull`}>
              <ArrowDown className="size-3" />
              {status.behind}
            </span>
          )}
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-60">
        <div className="px-2 pt-1.5 pb-2">
          <div className="truncate font-mono text-[12.5px] font-medium">{branch || 'Detached HEAD'}</div>
          <div className="mt-0.5 text-[11.5px] text-muted-foreground">
            {status?.tracking
              ? status.ahead || status.behind
                ? `${status.ahead} ahead, ${status.behind} behind its upstream`
                : 'Up to date with its upstream'
              : status?.hasRemote
                ? 'Not pushed yet'
                : 'No remote'}
            {status?.dirty && ' · uncommitted changes'}
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!!busy || !status?.dirty} onSelect={() => openDialog({ kind: 'commit', cwd })}>
          <GitCommitHorizontal />
          Commit all changes…
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!!busy || !status?.hasRemote} onSelect={() => run({ kind: 'push' })}>
          <ArrowUpFromLine />
          Push
          {!!status?.ahead && <span className="ml-auto text-[11.5px] text-muted-foreground tabular-nums">{status.ahead}</span>}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!!busy || !status?.tracking} onSelect={() => run({ kind: 'pull' })}>
          <ArrowDownToLine />
          Pull
          {!!status?.behind && <span className="ml-auto text-[11.5px] text-muted-foreground tabular-nums">{status.behind}</span>}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!!busy} onSelect={() => openDialog({ kind: 'branch', cwd })}>
          <GitBranch />
          Switch branch…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!!busy || !status?.dirty} onSelect={() => run({ kind: 'stash' })}>
          <Archive />
          Stash changes
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!!busy} onSelect={() => run({ kind: 'pop' })}>
          <ArchiveRestore />
          Pop latest stash
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {base && (
          <DropdownMenuItem
            disabled={!!busy}
            onSelect={() =>
              confirm(cwd, { kind: 'merge-base' }, `Merge ${branch} into ${base}?`, `The branch's commits go into ${base}. Uncommitted changes stay here.`, 'Merge')
            }
          >
            <GitMerge />
            Merge into {base}
          </DropdownMenuItem>
        )}
        {openPr ? (
          <DropdownMenuItem disabled={!!busy} onSelect={() => window.sophon.openExternal(pr.url)}>
            <GitPullRequest />
            Open pull request #{pr.number}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled={!!busy || !status?.hasRemote} onSelect={() => run({ kind: 'create-pr' })}>
            <GitPullRequestArrow />
            Create pull request
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => refreshGit(cwd, true)}>
          <RefreshCw />
          Refresh
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const checkIcon: Record<CheckTone, React.ReactNode> = {
  pass: <CircleCheck className="!text-success" />,
  fail: <CircleX className="!text-destructive" />,
  pending: <CircleDot className="!text-warning" />,
  skip: <CircleDot className="opacity-50" />,
}

const prTones = {
  open: { icon: GitPullRequest, className: 'text-success', label: 'Open' },
  draft: { icon: GitPullRequestDraft, className: 'text-muted-foreground', label: 'Draft' },
  merged: { icon: GitMerge, className: 'text-[#8250df] dark:text-[#a371f7]', label: 'Merged' },
  closed: { icon: GitPullRequestClosed, className: 'text-destructive', label: 'Closed' },
}

function prSubtitle(pr: PullRequest): string {
  const parts = [prTones[prTone(pr)].label]
  if (pr.head && pr.base) parts.push(`${pr.head} → ${pr.base}`)
  if (pr.review === 'APPROVED') parts.push('approved')
  else if (pr.review === 'CHANGES_REQUESTED') parts.push('changes requested')
  if (pr.mergeable === 'CONFLICTING') parts.push('conflicts')
  return parts.join(' · ')
}

/** The branch's pull request: its state and checks at a glance, merging in its menu. */
export function PullRequestBadge({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const pr = useReview((s) => s.prs[cwd])
  const busy = useReview((s) => s.busy[cwd])
  if (!pr) return null
  const tone = prTones[prTone(pr)]
  const Icon = tone.icon
  const checks = checksSummary(pr.checks)
  const open = prIsOpen(pr)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={cn(chip, 'gap-1.5 border border-border/80 px-2')} title={pr.title}>
          <Icon className={cn('size-3.5 shrink-0', tone.className)} />
          <span className="font-medium text-foreground tabular-nums">#{pr.number}</span>
          {checks && (
            <span
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                checks.tone === 'pass' ? 'bg-success' : checks.tone === 'fail' ? 'bg-destructive' : 'bg-warning pulse-dot',
              )}
              title={`${checks.passed} passed, ${checks.failed} failed, ${checks.pending} running`}
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <div className="px-2 pt-1.5 pb-2">
          <div className="flex items-start gap-2">
            <Icon className={cn('mt-0.5 size-4 shrink-0', tone.className)} />
            <div className="min-w-0">
              <div className="text-[13px] leading-[1.4] font-medium break-words">{pr.title}</div>
              <div className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
                #{pr.number} · {prSubtitle(pr)}
              </div>
            </div>
          </div>
        </div>
        {pr.checks.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>
              Checks
              {checks && ` · ${checks.passed}/${pr.checks.length} passed`}
            </DropdownMenuLabel>
            <div className="scroll-thin max-h-48 overflow-y-auto">
              {pr.checks.map((c) => (
                <div key={c.name} className="flex items-center gap-2 px-2 py-1 text-[12.5px] [&_svg]:size-3.5 [&_svg]:shrink-0">
                  {checkIcon[checkTone(c.status)]}
                  <span className="truncate">{c.name}</span>
                </div>
              ))}
            </div>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => window.sophon.openExternal(pr.url)}>
          <ExternalLink />
          Open on GitHub
        </DropdownMenuItem>
        {open && (
          <>
            <DropdownMenuItem
              disabled={!!busy || pr.draft}
              onSelect={() =>
                confirm(cwd, { kind: 'merge-pr', method: 'squash' }, `Squash and merge #${pr.number}?`, `Its commits go into ${pr.base || 'its base'} as one.`, 'Squash and merge')
              }
            >
              <GitMerge />
              Squash and merge
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!!busy || pr.draft}
              onSelect={() =>
                confirm(cwd, { kind: 'merge-pr', method: 'merge' }, `Merge #${pr.number}?`, `Its commits go into ${pr.base || 'its base'} with a merge commit.`, 'Merge')
              }
            >
              <GitMerge />
              Merge
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem onSelect={() => refreshGit(cwd, true)}>
          <RefreshCw />
          Refresh
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function runScript(workspaceId: string, name: string, start: boolean) {
  client
    .request(start ? 'workspace.script.start.request' : 'workspace.script.stop.request', { workspaceId, scriptName: name })
    .catch(failed(start ? `Could not start ${name}` : `Could not stop ${name}`))
}

/** The workspace's scripts and services (`paseo.json`): run state, health, start / stop, open. */
export function ScriptsMenu({ workspace }: { workspace: Workspace }) {
  const scripts = scriptsOf(workspace)
  if (!scripts.length) return null
  const running = scripts.filter((s) => s.running).length
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={cn(chip, 'h-7 gap-1.5 border border-border/80 px-2 text-[12px]')} title="Scripts and services">
          <Play className={cn('size-3.5', running ? 'fill-success text-success' : '')} />
          Scripts
          {running > 0 && <span className="text-muted-foreground tabular-nums">· {running}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-64">
        <DropdownMenuLabel>Scripts and services</DropdownMenuLabel>
        {scripts.map((s) => {
          const state = s.running ? (s.healthy === false ? 'Running · unhealthy' : s.healthy ? 'Running · healthy' : 'Running') : 'Stopped'
          return (
            <div key={s.name}>
              <DropdownMenuItem onSelect={() => runScript(workspace.id, s.name, !s.running)} className="items-start">
                {s.running ? <Square className="mt-0.5" /> : <Play className="mt-0.5" />}
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{s.name}</span>
                  <span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    <span
                      className={cn(
                        'size-1.5 rounded-full',
                        !s.running ? 'bg-muted-foreground/40' : s.healthy === false ? 'bg-destructive' : 'bg-success',
                      )}
                    />
                    {state} · {s.running ? 'stop' : 'start'}
                  </span>
                </div>
              </DropdownMenuItem>
              {s.running && s.url && (
                <DropdownMenuItem onSelect={() => window.sophon.openExternal(s.url as string)} className="pl-8">
                  <Globe />
                  <span className="truncate">Open {s.url}</span>
                </DropdownMenuItem>
              )}
            </div>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
