// One GitHub pull request: its status, title, metadata, actions (merge, draft,
// close, Ask, Review on GitHub), and its Summary, Code (diff), and Checks tabs.
// Shared between the Inbox page, the right Explorer PR panel (`compact`),
// workspace PR tabs (`full`), and the standalone PR page (`full`).

import {
  ArrowLeft,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleX,
  Copy,
  ExternalLink,
  GitCompare,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  LoaderCircle,
  Maximize2,
  MessageSquare,
  Minus,
  MoreHorizontal,
  PanelRight,
  RotateCw,
  Sparkles,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { PullRequestTab } from '@aries/core/github'
import { Card, Spinner, Textarea } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { isZh, plural, t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { notify } from '@/store/app'
import { WorkingMark } from '@/features/shell/Mark'
import { type CheckRow, checksOf, type Detail, detailOf, fixPrompt, parsePatch } from '../pages/github'
import { agoLong } from '../pages/dialogLib'
import { DiffView } from '../review/DiffView'
import { Markdown } from '../timeline/Markdown'
import {
  act,
  checksKey,
  commentOnPr,
  diffKey,
  loadPullRequestDiff,
  localRoot,
  refreshPullRequest,
  sendPrPromptToAgent,
  useInbox,
  viewKey,
} from './store'

type Json = Record<string, unknown>
const s = (v: unknown, k: string): string => (typeof (v as Json)?.[k] === 'string' ? ((v as Json)[k] as string) : '')

const VIOLET = 'text-[#8250df] dark:text-[#a78bfa]'

export function statusMark(state: string, draft: boolean): [ReactNode, string, string] {
  switch (state.toLowerCase()) {
    case 'merged':
      return [<GitMerge key="m" />, VIOLET, t('Merged')]
    case 'closed':
      return [<GitPullRequestClosed key="c" />, 'text-destructive', t('Closed')]
    default:
      return draft
        ? [<GitPullRequestDraft key="d" />, 'text-muted-foreground', t('Draft')]
        : [<GitPullRequest key="o" />, 'text-success', isZh() ? '开启' : t('Open')]
  }
}

export function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('fill-current', className)}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

export function Chip({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'warning' }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium',
        tone === 'warning' ? 'bg-warning/14 text-warning' : 'bg-muted text-muted-foreground',
      )}
    >
      {children}
    </span>
  )
}

export const LabelChip = ({ name }: { name: string }) => (
  <span className="inline-flex h-[18px] max-w-[120px] items-center truncate rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground">
    {name}
  </span>
)

function Person({ login, size }: { login: string; size: number }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span className="overflow-hidden rounded-full bg-foreground/8" style={{ width: size, height: size }}>
        <img src={`https://github.com/${login}.png?size=${size * 2}`} alt="" className="size-full object-cover" />
      </span>
      <span className="truncate text-[13px] text-muted-foreground">{login}</span>
    </span>
  )
}

const Dot = () => <span className="text-[13px] text-muted-foreground/60">·</span>

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 [&_svg]:size-3.5"
    >
      {children}
    </button>
  )
}

function reviewInfo(decision: string): [string, string] | null {
  if (decision === 'APPROVED') return [t('Approved'), 'text-success']
  if (decision === 'CHANGES_REQUESTED') return [t('Changes requested'), 'text-destructive']
  if (decision === 'REVIEW_REQUIRED') return [t('Review required'), 'text-warning']
  return null
}

function Head({
  repo,
  d,
  compact,
  busy,
  onRefresh,
  onOpenInPanel,
}: {
  repo: string
  d: Detail
  compact: boolean
  busy: boolean
  onRefresh: () => void
  onOpenInPanel?: () => void
}) {
  const [glyph, tone, state] = statusMark(d.state, d.draft)
  const review = reviewInfo(d.reviewDecision)

  if (compact) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className={cn('inline-flex items-center gap-1 font-medium [&_svg]:size-3', tone)}>
            {glyph}
            {state}
          </span>
          {review && (
            <>
              <Dot />
              <span className={cn('font-medium', review[1])}>{review[0]}</span>
            </>
          )}
          {(d.additions > 0 || d.deletions > 0) && (
            <>
              <Dot />
              <span className="font-mono text-[11.5px]">
                <span className="text-success">+{d.additions}</span>{' '}
                <span className="text-destructive">−{d.deletions}</span>
              </span>
            </>
          )}
        </div>
        <h1 className="selectable text-[15px] leading-[21px] font-semibold break-words">{d.title}</h1>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-muted-foreground">
          {d.author && <Person login={d.author} size={15} />}
          {d.updatedAt && (
            <>
              {d.author && <Dot />}
              <span>{tf('Updated {}', agoLong(d.updatedAt))}</span>
            </>
          )}
        </div>
        {d.base && d.head && (
          <button
            type="button"
            title={t('Copy branch name')}
            onClick={() => void navigator.clipboard.writeText(d.head).then(() => notify(t('Copied')))}
            className="flex max-w-full items-center gap-1 self-start rounded-md bg-muted/70 px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-accent"
          >
            <GitCompare className="size-3 shrink-0" />
            <span className="min-w-0 truncate font-mono">
              {d.base} ← {d.head}
            </span>
            <Copy className="size-2.5 shrink-0 opacity-65" />
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5 text-[13px]">
        <GithubMark className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">
          {t('Pull request')} #{d.number}
        </span>
        <span className={cn('[&_svg]:size-[13px]', tone)}>{glyph}</span>
        <span className={cn('font-medium', tone)}>{state}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{repo}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton label={t('Refresh')} onClick={onRefresh}>
            <RotateCw className={cn(busy && 'animate-spin')} />
          </IconButton>
          {onOpenInPanel && (
            <IconButton label={t('Open in side panel')} onClick={onOpenInPanel}>
              <PanelRight />
            </IconButton>
          )}
        </div>
      </div>
      <h1 className="selectable line-clamp-2 text-[20px] leading-[26px] font-semibold">{d.title}</h1>
      <div className="flex flex-wrap items-center gap-2">
        {d.author && (
          <>
            <Person login={d.author} size={16} />
            <Dot />
          </>
        )}
        {d.assignees.length === 0 ? (
          <span className="text-[13px] text-muted-foreground">{t('Unassigned')}</span>
        ) : (
          <span className="flex gap-2">
            {d.assignees.map((a) => (
              <Person key={a} login={a} size={16} />
            ))}
          </span>
        )}
        {d.createdAt && (
          <>
            <Dot />
            <span className="text-[13px] text-muted-foreground">{tf('Created {}', agoLong(d.createdAt))}</span>
          </>
        )}
        <Dot />
        <span className="text-[13px] text-muted-foreground">{tf('Updated {}', agoLong(d.updatedAt))}</span>
        {d.base && d.head && (
          <>
            <Dot />
            <span className="flex items-center gap-1">
              <GitCompare className="size-3 text-muted-foreground" />
              <span className="truncate text-[13px] text-muted-foreground">
                {d.base} ← {d.head}
              </span>
              <button
                type="button"
                aria-label={t('Copy branch name')}
                title={t('Copy branch name')}
                onClick={() => void navigator.clipboard.writeText(d.head).then(() => notify(t('Copied')))}
                className="flex size-5 items-center justify-center rounded-sm hover:bg-accent"
              >
                <Copy className="size-[11px] text-muted-foreground/70" />
              </button>
            </span>
          </>
        )}
        {review && (
          <>
            <Dot />
            <span className={cn('text-[13px]', review[1])}>{review[0]}</span>
          </>
        )}
      </div>
    </div>
  )
}

function actionCopy(action: string, base: string, head: string): [string, string, string] {
  const source = head ? `“${head}”` : t('this branch')
  const dest = base ? `“${base}”` : t('the base branch')
  switch (action) {
    case 'merge':
      return [
        t('Merge this pull request?'),
        tf('Every commit from {} will be added to {} with a merge commit.', source, dest),
        t('Merge pull request'),
      ]
    case 'squash':
      return [
        t('Squash and merge?'),
        tf('The commits from {} will be combined into one commit on {}.', source, dest),
        t('Squash and merge'),
      ]
    case 'rebase':
      return [
        t('Rebase and merge?'),
        tf('The commits from {} will be rebased individually onto {}.', source, dest),
        t('Rebase and merge'),
      ]
    case 'draft':
      return [
        t('Convert to draft?'),
        t('Reviewers will see that this pull request is not ready to merge.'),
        t('Convert to draft'),
      ]
    case 'ready':
      return [
        t('Mark as ready for review?'),
        t('Reviewers will see that this pull request is ready for feedback.'),
        t('Ready for review'),
      ]
    case 'close':
      return [
        t('Close this pull request?'),
        t('The pull request will close without merging. You can reopen it later.'),
        t('Close pull request'),
      ]
    default:
      return [
        t('Reopen this pull request?'),
        t('The pull request will return to the open state.'),
        t('Reopen pull request'),
      ]
  }
}

function Outline({
  label,
  icon,
  danger,
  onClick,
}: {
  label: string
  icon: ReactNode
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded-md border border-foreground/15 px-3 text-[13px] [&_svg]:size-3.5',
        danger ? 'hover:bg-destructive/8' : 'hover:bg-accent',
      )}
    >
      {icon}
      {label}
    </button>
  )
}

function Actions({
  repo,
  d,
  compact,
  externalUrl,
  agentId,
  workspaceId,
}: {
  repo: string
  d: Detail
  compact: boolean
  externalUrl: string
  agentId?: string
  workspaceId?: string
}) {
  const [confirm, setConfirm] = useState<string | null>(null)
  const [way, setWay] = useState<'merge' | 'squash' | 'rebase'>('squash')
  // An action waits on GitHub until it shows: the merge button turns with it.
  const acting = useInbox((st) => !!st.loading[viewKey(repo, d.number)])
  useEffect(() => {
    setConfirm(null)
  }, [repo, d.number])
  const open = d.state.toLowerCase() === 'open'
  const merged = d.state.toLowerCase() === 'merged'
  const wayWord = compact
    ? way === 'squash'
      ? t('Squash')
      : way === 'rebase'
        ? t('Rebase')
        : t('Merge')
    : way === 'squash'
      ? t('Squash and merge')
      : way === 'rebase'
        ? t('Rebase and merge')
        : t('Merge pull request')
  const conflicting = open && d.mergeable.toUpperCase() === 'CONFLICTING'
  const picks: ['merge' | 'squash' | 'rebase', string, string][] = [
    [
      'merge',
      t('Create a merge commit'),
      t('All commits from this branch will be added to the base branch via a merge commit.'),
    ],
    [
      'squash',
      t('Squash and merge'),
      t('The commits from this branch will be combined into one commit in the base branch.'),
    ],
    ['rebase', t('Rebase and merge'), t('The commits from this branch will be rebased and added to the base branch.')],
  ]
  const ask = () =>
    sendPrPromptToAgent(tf('About pull request {} ({}): ', externalUrl, d.title), repo, { agentId, workspaceId })

  const asked = confirm ? actionCopy(confirm, d.base, d.head) : null
  const tone =
    confirm === 'close'
      ? 'bg-destructive/18 text-destructive hover:bg-destructive/28'
      : confirm && ['merge', 'squash', 'rebase'].includes(confirm)
        ? 'bg-success/18 text-success hover:bg-success/28'
        : 'bg-foreground/18 text-foreground hover:bg-foreground/28'

  return (
    <div className="flex flex-col gap-2">
      {/* The question before an action floats under the buttons, nothing below it moving. */}
      <Popover open={!!confirm} onOpenChange={(next) => !next && setConfirm(null)}>
        <PopoverAnchor asChild>
          <div className="flex flex-wrap items-center gap-1.5">
            {open && !d.draft && (
              <div className="flex h-7 overflow-hidden rounded-md bg-foreground text-background">
                <button
                  type="button"
                  disabled={acting}
                  onClick={() => setConfirm(way)}
                  className={cn(
                    'flex items-center gap-1.5 font-medium hover:opacity-85 disabled:opacity-60',
                    compact ? 'px-2.5 text-[12.5px]' : 'px-3 text-[13px]',
                  )}
                >
                  {acting ? <LoaderCircle className="size-3.5 animate-spin" /> : <GitMerge className="size-3.5" />}
                  {wayWord}
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('Merge options')}
                      className="flex w-6 items-center justify-center border-l border-background/25"
                    >
                      <ChevronDown className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-72">
                    {picks.map(([w, label, detail]) => (
                      <DropdownMenuItem key={w} onSelect={() => setWay(w)} className="items-start">
                        <Check className={cn('mt-0.5', way !== w && 'opacity-0')} />
                        <span className="flex flex-col gap-0.5">
                          <span className="text-[13px]">{label}</span>
                          <span className="text-[12px] text-muted-foreground">{detail}</span>
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}
            {!compact &&
              open &&
              (d.draft ? (
                <Outline label={t('Ready for review')} icon={<GitPullRequest />} onClick={() => setConfirm('ready')} />
              ) : (
                <Outline
                  label={t('Convert to draft')}
                  icon={<GitPullRequestDraft />}
                  onClick={() => setConfirm('draft')}
                />
              ))}
            {!compact && open && (
              <Outline
                label={t('Close pull request')}
                icon={<GitPullRequestClosed />}
                danger
                onClick={() => setConfirm('close')}
              />
            )}
            {!compact && !open && !merged && (
              <Outline
                label={t('Reopen pull request')}
                icon={<GitPullRequest />}
                onClick={() => setConfirm('reopen')}
              />
            )}
            <Outline label={t('Ask')} icon={<MessageSquare />} onClick={ask} />
            {compact ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('More')}
                    title={t('More')}
                    className="flex size-7 items-center justify-center rounded-md border border-foreground/15 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  {open &&
                    (d.draft ? (
                      <DropdownMenuItem onSelect={() => setConfirm('ready')}>
                        <GitPullRequest />
                        {t('Ready for review')}
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem onSelect={() => setConfirm('draft')}>
                        <GitPullRequestDraft />
                        {t('Convert to draft')}
                      </DropdownMenuItem>
                    ))}
                  {d.head && (
                    <DropdownMenuItem
                      onSelect={() => void navigator.clipboard.writeText(d.head).then(() => notify(t('Copied')))}
                    >
                      <Copy />
                      {t('Copy branch name')}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => void window.aries.openExternal(externalUrl)}>
                    <ExternalLink />
                    {t('Review on GitHub')}
                  </DropdownMenuItem>
                  {open && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => setConfirm('close')}>
                        <GitPullRequestClosed />
                        {t('Close pull request')}
                      </DropdownMenuItem>
                    </>
                  )}
                  {!open && !merged && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => setConfirm('reopen')}>
                        <GitPullRequest />
                        {t('Reopen pull request')}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <button
                type="button"
                onClick={() => void window.aries.openExternal(externalUrl)}
                className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent"
              >
                <ExternalLink className="size-3.5" />
                {t('Review on GitHub')}
              </button>
            )}
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="start"
          className="flex w-[340px] flex-col gap-1 p-3"
          // A menu closing hands its focus back to its button: not a reason to close the question it opened.
          onFocusOutside={(e) => e.preventDefault()}
        >
          {asked && (
            <>
              <span className="text-[13px] font-medium">{asked[0]}</span>
              <span className="text-[12.5px] text-muted-foreground">{asked[1]}</span>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                  {t('Cancel')}
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    if (!confirm) return
                    setConfirm(null)
                    act(repo, d.number, confirm)
                  }}
                  className={cn('h-7 rounded-md px-3 text-[13px] font-medium', tone)}
                >
                  {asked[2]}
                </button>
              </div>
            </>
          )}
        </PopoverContent>
      </Popover>
      {conflicting && (
        <p className="text-[12.5px] text-warning">{t('This branch has conflicts: resolve them before merging')}</p>
      )}
    </div>
  )
}

function Message({ children }: { children: ReactNode }) {
  return <div className="flex justify-center py-8 text-center text-[14px] text-muted-foreground">{children}</div>
}

function Failure({ words, externalUrl, onRetry }: { words: string; externalUrl: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-10">
      <CircleAlert className="size-5 text-destructive" />
      <p className="max-w-[460px] text-center text-[13px] text-destructive">{words}</p>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <Button size="sm" variant="secondary" onClick={() => void window.aries.openExternal(externalUrl)}>
          <ExternalLink className="size-3.5" />
          {t('Open in browser')}
        </Button>
        {onRetry && (
          <Button size="sm" variant="ghost" onClick={onRetry}>
            <RotateCw className="size-3.5" />
            {t('Try again')}
          </Button>
        )}
      </div>
    </div>
  )
}

function Summary({ repo, d, compact }: { repo: string; d: Detail; compact: boolean }) {
  const [words, setWords] = useState('')
  const [sending, setSending] = useState(false)
  useEffect(() => {
    setWords('')
    setSending(false)
  }, [repo, d.number])
  const send = async () => {
    const body = words.trim()
    if (!body || !repo || sending) return
    setSending(true)
    const ok = await commentOnPr(repo, d.number, body)
    setSending(false)
    if (ok) setWords('')
  }
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div
        className={cn(
          'mx-auto flex w-full max-w-[1024px] flex-col',
          compact ? 'gap-4 px-4 pt-3.5 pb-6' : 'gap-5 px-8 pt-5 pb-8',
        )}
      >
        {d.labels.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {d.labels.map((l) => (
              <LabelChip key={l} name={l} />
            ))}
          </div>
        )}
        {d.body.trim() ? (
          <Markdown
            text={d.body.trim()}
            className={cn('selectable', compact ? 'text-[13.5px] leading-[22px]' : 'text-[14.5px] leading-6')}
          />
        ) : (
          <p className="text-[13px] text-muted-foreground">{t('No description')}</p>
        )}
        {d.comments.length > 0 && (
          <div className="flex flex-col gap-3 border-t pt-2">
            <span className="pt-2 text-[11.5px] font-medium text-muted-foreground">
              {tf('{} comments', d.comments.length)}
            </span>
            <div className="flex flex-col gap-4">
              {d.comments.map((c, i) => {
                const review =
                  c.review === 'APPROVED'
                    ? [t('approved'), 'text-success']
                    : c.review === 'CHANGES_REQUESTED'
                      ? [t('requested changes'), 'text-destructive']
                      : c.review === 'COMMENTED'
                        ? [t('reviewed'), 'text-muted-foreground']
                        : null
                return (
                  <div key={`${c.at}-${i}`} className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Person login={c.author} size={20} />
                      {review && <span className={cn('text-[13px] font-medium', review[1])}>{review[0]}</span>}
                      <span className="text-[11.5px] text-muted-foreground/70">{agoLong(c.at)}</span>
                    </div>
                    {c.body.trim() && (
                      <Markdown
                        text={c.body.trim()}
                        className={cn('selectable text-[13px] leading-[21px]', compact ? 'ml-5' : 'ml-7')}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <Textarea
            value={words}
            onChange={(e) => setWords(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void send()
              }
            }}
            placeholder={t('Leave a comment')}
            className="min-h-14 resize-none border-0 p-0 shadow-none focus-visible:ring-0"
          />
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" disabled={!words.trim() || sending} onClick={() => void send()}>
              {sending ? <Spinner className="size-3.5" /> : <MessageSquare />}
              {t('Comment')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function Code({
  repo,
  number,
  compact,
  externalUrl,
  onOpenInTab,
}: {
  repo: string
  number: number
  compact: boolean
  externalUrl: string
  onOpenInTab?: () => void
}) {
  const key = diffKey(repo, number)
  const answer = useInbox((st) => st.data[key])
  const [layout, setLayout] = useState<'split' | 'unified'>(compact ? 'unified' : 'split')
  useEffect(() => {
    setLayout(compact ? 'unified' : 'split')
  }, [compact])
  useEffect(() => {
    loadPullRequestDiff(repo, number)
  }, [repo, number])
  const files = useMemo(() => (answer?.ok ? parsePatch(s(answer.value, 'patch')) : []), [answer])
  if (!answer) return <Message>{t('Loading changes…')}</Message>
  if (!answer.ok) {
    return (
      <Failure words={answer.error} externalUrl={externalUrl} onRetry={() => loadPullRequestDiff(repo, number, true)} />
    )
  }
  if (!files.length) return <Message>{t('No changes')}</Message>
  const additions = files.reduce((sum, f) => sum + f.additions, 0)
  const deletions = files.reduce((sum, f) => sum + f.deletions, 0)
  return (
    <div
      className={cn(
        'scroll-thin flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto',
        compact ? 'px-3 py-3' : 'px-8 py-4',
      )}
    >
      <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
        <span>{plural(files.length, '1 file', '{} files')}</span>
        <span className="font-mono">
          <span className="text-success">+{additions}</span> <span className="text-destructive">−{deletions}</span>
        </span>
        <span className="flex-1" />
        {compact && onOpenInTab ? (
          <button
            type="button"
            onClick={onOpenInTab}
            className="flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Maximize2 className="size-3" />
            {t('Open in a tab')}
          </button>
        ) : (
          !compact && (
            <div className="flex items-center rounded-md border p-0.5 text-[11.5px]">
              {(['unified', 'split'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setLayout(mode)}
                  className={cn(
                    'rounded-sm px-2 py-0.5 font-medium transition-colors',
                    layout === mode ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {mode === 'unified' ? t('Unified') : t('Split')}
                </button>
              ))}
            </div>
          )
        )}
      </div>
      {answer.value.truncated === true && (
        <p className="text-[13px] text-warning">{t('This diff is long and was cut: GitHub has all of it')}</p>
      )}
      {files.map((f) => (
        <div key={f.path} className="overflow-hidden rounded-lg border">
          <div className="flex h-8 items-center gap-2 border-b bg-muted/40 px-3 font-mono text-[12px]">
            <span className="min-w-0 flex-1 truncate">{f.path}</span>
            <span className="text-success">+{f.additions}</span>
            <span className="text-destructive">−{f.deletions}</span>
          </div>
          <DiffView file={f} layout={compact ? 'unified' : layout} />
        </div>
      ))}
    </div>
  )
}

function Checks({
  repo,
  d,
  checks,
  compact,
  agentId,
  workspaceId,
}: {
  repo: string
  d: Detail
  checks: CheckRow[] | null
  compact: boolean
  agentId?: string
  workspaceId?: string
}) {
  if (!checks) return <Message>{t('Loading checks…')}</Message>
  if (!checks.length) return <Message>{t('No checks reported')}</Message>
  const failing = checks.filter((c) => c.state === 'failed')
  const canFix = !!agentId || !!workspaceId || !!localRoot(repo)
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className={cn('flex flex-col gap-3', compact ? 'px-3.5 pt-3.5 pb-6' : 'px-8 pt-5 pb-8')}>
        {failing.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-destructive/8 p-3">
            <CircleX className="size-4 shrink-0 text-destructive" />
            <span className="min-w-0 flex-1 text-[13px]">{tf('{} checks failing', failing.length)}</span>
            {canFix && (
              <Button
                size="sm"
                onClick={() => sendPrPromptToAgent(fixPrompt(repo, d, failing), repo, { agentId, workspaceId })}
              >
                <Sparkles />
                {t('Fix with agent')}
              </Button>
            )}
          </div>
        )}
        <Card>
          {checks.map((c, i) => {
            const [glyph, tone, word] =
              c.state === 'passed'
                ? [<CircleCheck key="p" />, 'text-success', t('Passed')]
                : c.state === 'failed'
                  ? [<CircleX key="f" />, 'text-destructive', t('Failed')]
                  : c.state === 'running'
                    ? [<CircleDot key="r" />, 'text-warning', t('Running')]
                    : [<Minus key="s" />, 'text-muted-foreground/60', t('Skipped')]
            return (
              <button
                key={`${c.workflow}/${c.name}/${i}`}
                type="button"
                onClick={() => c.url && void window.aries.openExternal(c.url)}
                className={cn(
                  'flex w-full items-center gap-2.5 text-left hover:bg-accent/60 [&+&]:border-t',
                  compact ? 'px-3 py-2.5' : 'px-4 py-3',
                )}
              >
                <span className={cn('shrink-0 [&_svg]:size-[15px]', tone)}>{glyph}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{c.name}</span>
                  {c.workflow && (
                    <span className="block truncate text-[11.5px] text-muted-foreground">{c.workflow}</span>
                  )}
                </span>
                <span className={cn('shrink-0 text-[11.5px]', tone)}>{word}</span>
                {c.url && <ExternalLink className="size-3 shrink-0 text-muted-foreground/60" />}
              </button>
            )
          })}
        </Card>
      </div>
    </div>
  )
}

function Tab({ label, on, lead, onClick }: { label: string; on: boolean; lead?: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="group/tab flex h-9 flex-col justify-end rounded-sm">
      <span
        className={cn(
          'flex flex-1 items-center gap-1.5 px-0.5 text-[13px] font-medium',
          on ? 'text-foreground' : 'text-muted-foreground group-hover/tab:text-foreground',
        )}
      >
        {label}
        {lead}
      </span>
      <span className={cn('h-0.5 rounded-[1px]', on ? 'bg-foreground' : 'bg-transparent')} />
    </button>
  )
}

export interface PullRequestProps {
  repo: string
  number: number
  /** Original clicked URL (keeps anchors like `#issuecomment-…` for opening in browser). */
  url?: string
  /** Initial tab (`code` for `/files`, `checks` for `/checks`). */
  initialTab?: PullRequestTab
  /** Monotonic trigger stamp when the same PR link is clicked again. */
  openedAt?: number
  /** `'compact'` for the right Explorer panel; `'full'` for Inbox, workspace tabs, and full page. */
  variant?: 'full' | 'compact'
  /** Active conversation id when opened from chat (Ask / Fix with agent fills its composer). */
  agentId?: string
  /** Active workspace id when opened from a workspace (including draft chats). */
  workspaceId?: string
  /** Optional back handler (e.g. PR-to-PR navigation history in the Explorer panel). */
  onBack?: () => void
  /** Promotes the compact panel into a full-width workspace tab, keeping the active sub-tab. */
  onOpenInTab?: (tab: PullRequestTab) => void
  /** Docks a full-width workspace PR tab back into the right Explorer panel. */
  onOpenInPanel?: (tab: PullRequestTab) => void
}

export function PullRequest({
  repo,
  number,
  url,
  initialTab,
  openedAt,
  variant = 'full',
  agentId,
  workspaceId,
  onBack,
  onOpenInTab,
  onOpenInPanel,
}: PullRequestProps) {
  const compact = variant === 'compact'
  const answer = useInbox((st) => st.data[viewKey(repo, number)])
  const busy = useInbox((st) => !!st.loading[viewKey(repo, number)] || !!st.loading[checksKey(repo, number)])
  const checksAnswer = useInbox((st) => st.data[checksKey(repo, number)])
  const checks = checksAnswer?.ok ? checksOf(checksAnswer.value) : null
  const [tab, setTab] = useState<PullRequestTab>(initialTab ?? 'summary')
  const lastPr = useRef(`${repo}#${number}`)

  useEffect(() => {
    const id = `${repo}#${number}`
    if (lastPr.current !== id) {
      lastPr.current = id
      setTab(initialTab ?? 'summary')
    } else if (initialTab) {
      setTab(initialTab)
    }
  }, [repo, number, initialTab, openedAt])

  useEffect(() => {
    refreshPullRequest(repo, number)
  }, [repo, number, openedAt])

  const detail = answer?.ok ? detailOf(answer.value) : null
  const externalUrl = url || detail?.url || `https://github.com/${repo}/pull/${number}`
  const onRefresh = () => refreshPullRequest(repo, number, { diff: tab === 'code', notifyOnError: true })

  const compactToolbar = compact ? (
    <div className="flex h-[34px] shrink-0 items-center gap-1 border-b px-2">
      {onBack && (
        <IconButton label={t('Back')} onClick={onBack}>
          <ArrowLeft />
        </IconButton>
      )}
      <GithubMark className="ml-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <span
        className="min-w-0 flex-1 truncate text-[12px] font-medium text-muted-foreground"
        title={`${repo}#${number}`}
      >
        {repo} #{number}
      </span>
      <IconButton label={t('Refresh')} onClick={onRefresh}>
        <RotateCw className={cn(busy && 'animate-spin')} />
      </IconButton>
      <IconButton label={t('Review on GitHub')} onClick={() => void window.aries.openExternal(externalUrl)}>
        <ExternalLink />
      </IconButton>
      {onOpenInTab && (
        <IconButton label={t('Open in a tab')} onClick={() => onOpenInTab(tab)}>
          <Maximize2 />
        </IconButton>
      )}
    </div>
  ) : null

  if (!answer) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="pr-detail">
        {compactToolbar}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 pb-12">
          <WorkingMark className="size-5" />
          {!compact && (
            <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <span>
                {repo} #{number}
              </span>
              <button
                type="button"
                onClick={() => void window.aries.openExternal(externalUrl)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] text-foreground hover:bg-accent"
              >
                <ExternalLink className="size-3.5" />
                {t('Open in browser')}
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }

  if (!answer.ok || !detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="pr-detail">
        {compactToolbar}
        <Failure
          words={answer.ok ? '' : answer.error}
          externalUrl={externalUrl}
          onRetry={() => refreshPullRequest(repo, number)}
        />
      </div>
    )
  }

  const mark =
    !checks || !checks.length ? null : checks.some((c) => c.state === 'failed') ? (
      <CircleX className="size-3 text-destructive" />
    ) : checks.some((c) => c.state === 'running') ? (
      <LoaderCircle className="size-3 animate-spin text-warning" />
    ) : (
      <CircleCheck className="size-3 text-success" />
    )

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="pr-detail">
      {compactToolbar}
      <div className="border-b">
        <div className={cn('flex flex-col', compact ? 'gap-2.5 px-4 pt-3' : 'gap-2.5 px-8 pt-5')}>
          <Head
            repo={repo}
            d={detail}
            compact={compact}
            busy={busy}
            onRefresh={onRefresh}
            onOpenInPanel={onOpenInPanel ? () => onOpenInPanel(tab) : undefined}
          />
          <Actions
            repo={repo}
            d={detail}
            compact={compact}
            externalUrl={externalUrl}
            agentId={agentId}
            workspaceId={workspaceId}
          />
          <div className="flex gap-4">
            <Tab label={t('Summary')} on={tab === 'summary'} onClick={() => setTab('summary')} />
            <Tab
              label={t('Code')}
              on={tab === 'code'}
              lead={
                detail.changedFiles > 0 ? (
                  <span className="font-mono text-[11px] text-muted-foreground">{detail.changedFiles}</span>
                ) : undefined
              }
              onClick={() => setTab('code')}
            />
            <Tab label={t('Checks')} on={tab === 'checks'} lead={mark} onClick={() => setTab('checks')} />
          </div>
        </div>
      </div>
      {tab === 'summary' && <Summary repo={repo} d={detail} compact={compact} />}
      {tab === 'code' && (
        <Code
          repo={repo}
          number={number}
          compact={compact}
          externalUrl={externalUrl}
          onOpenInTab={onOpenInTab ? () => onOpenInTab('code') : undefined}
        />
      )}
      {tab === 'checks' && (
        <Checks repo={repo} d={detail} checks={checks} compact={compact} agentId={agentId} workspaceId={workspaceId} />
      )}
    </div>
  )
}
