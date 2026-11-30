// One pull request (the NSH app's `pull_request` in
// `src/ui/shared/github.rs`): its head (state, title, who, when, branches,
// review), its actions (merge its way, draft or ready, close or reopen,
// ask an agent, GitHub's page), each asked first; and its Summary, Code and
// Checks. Beside the inbox's list, and as a page of its own.

import {
  ArrowLeft,
  Check as CheckIcon,
  ChevronDown,
  ChevronRight,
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
  type LucideIcon,
  MessageSquare,
  Minus,
  Sparkles,
} from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { DiffView } from '@/features/review/DiffView'
import { Markdown } from '@/features/timeline/Markdown'
import { t, tf, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { notify, openAgent, useApp } from '@/store/app'
import {
  type Action,
  actionCopy,
  agoLong,
  type Check,
  checksOf,
  type Comment,
  type Detail,
  detailOf,
  fixPrompt,
  isMerged,
  isOpen,
  parsePatch,
} from './model'
import { Dot, Failure, LabelChip, Loading, Message, Person, statusMark } from './parts'
import { act, comment, fixWithAgent, loadDiff, localRoot, openInbox, refreshPullRequest, useGithub } from './store'

type Tab = 'summary' | 'code' | 'checks'

/** One pull request; `agent`: the conversation it was opened from ("Fix with agent" writes there). */
export function PullRequestView({ repo, number, agent }: { repo: string; number: number; agent?: string }) {
  useZh()
  const viewKey = `view:${repo}#${number}`
  const answer = useGithub((s) => s.data[viewKey])
  const busy = useGithub((s) => !!s.loading[viewKey])
  const checksAnswer = useGithub((s) => s.data[`checks:${repo}#${number}`])
  const checks = useMemo(() => (checksAnswer?.ok ? checksOf(checksAnswer.value) : undefined), [checksAnswer])
  const [tab, setTab] = useState<Tab>('summary')
  const detail = useMemo(() => (answer?.ok ? detailOf(answer.value) : undefined), [answer])

  if (!answer)
    return (
      <div className="flex flex-1 justify-center pt-20">
        <Loading />
      </div>
    )
  if (!answer.ok || !detail) return <Failure message={answer.ok ? '' : answer.error} />
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-pull-request={`${repo}#${number}`}>
      {/* The head, fixed over what scrolls. */}
      <div className="shrink-0 border-b">
        <div className="flex flex-col gap-2.5 px-8 pt-5">
          <Head repo={repo} d={detail} />
          <Actions repo={repo} d={detail} busy={busy} />
          <Tabs tab={tab} setTab={setTab} checks={checks} />
        </div>
      </div>
      {tab === 'summary' ? (
        <Summary repo={repo} d={detail} />
      ) : tab === 'code' ? (
        <Code repo={repo} number={number} />
      ) : (
        <Checks repo={repo} d={detail} checks={checks} agent={agent} />
      )}
    </div>
  )
}

function Head({ repo, d }: { repo: string; d: Detail }) {
  const { Icon, tone, word } = statusMark(d.state, d.draft)
  const review =
    d.reviewDecision === 'APPROVED'
      ? [t('Approved'), 'text-success']
      : d.reviewDecision === 'CHANGES_REQUESTED'
        ? [t('Changes requested'), 'text-destructive']
        : d.reviewDecision === 'REVIEW_REQUIRED'
          ? [t('Review required'), 'text-warning']
          : null
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
        <GithubMarkMuted />
        <span className="text-muted-foreground">
          {t('Pull request')} #{d.number}
        </span>
        <Icon className={cn('size-[13px] shrink-0', tone)} />
        <span className={cn('font-medium', tone)}>{word}</span>
        <span className="truncate text-muted-foreground">{repo}</span>
      </div>
      <h1 className="selectable line-clamp-2 text-[20px] leading-[26px] font-semibold">{d.title}</h1>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
        {d.author && (
          <>
            <Person login={d.author} />
            <Dot />
          </>
        )}
        {d.assignees.length === 0 ? (
          <span>{t('Unassigned')}</span>
        ) : (
          <span className="flex gap-2">
            {d.assignees.map((a) => (
              <Person key={a} login={a} />
            ))}
          </span>
        )}
        {d.createdAt && (
          <>
            <Dot />
            <span>{tf('Created {}', agoLong(d.createdAt))}</span>
          </>
        )}
        <Dot />
        <span>{tf('Updated {}', agoLong(d.updatedAt))}</span>
        {d.base && d.head && (
          <>
            <Dot />
            <span className="flex min-w-0 items-center gap-1">
              <GitCompare className="size-3 shrink-0" />
              <span className="truncate">
                {d.base} ← {d.head}
              </span>
              <button
                type="button"
                aria-label={t('Copy branch name')}
                title={t('Copy branch name')}
                onClick={() => {
                  void navigator.clipboard.writeText(d.head)
                  notify(t('Copied'))
                }}
                className="flex size-5 items-center justify-center rounded-sm text-muted-foreground/60 hover:bg-foreground/[0.06]"
              >
                <Copy className="size-[11px]" />
              </button>
            </span>
          </>
        )}
        {review && (
          <>
            <Dot />
            <span className={review[1]}>{review[0]}</span>
          </>
        )}
      </div>
    </div>
  )
}

function GithubMarkMuted() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 shrink-0 fill-muted-foreground">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

/** An outlined action of the head. */
function Outline({ label, Icon, danger, onClick }: { label: string; Icon: LucideIcon; danger?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded-md border border-foreground/[0.16] px-3 text-[12px] whitespace-nowrap',
        danger ? 'hover:bg-destructive/[0.08]' : 'hover:bg-foreground/[0.06]',
      )}
    >
      <Icon className="size-3.5" />
      {label}
    </button>
  )
}

type Way = 'merge' | 'squash' | 'rebase'

/** Merge (its way picked beside it), draft or ready, close or reopen, ask an agent, GitHub's page; each asked first. */
function Actions({ repo, d, busy }: { repo: string; d: Detail; busy: boolean }) {
  const [confirm, setConfirm] = useState<Action | null>(null)
  const [way, setWay] = useState<Way>('merge')
  const open = isOpen(d)
  const merged = isMerged(d)
  const wayWord = way === 'squash' ? t('Squash and merge') : way === 'rebase' ? t('Rebase and merge') : t('Merge pull request')
  const ways: [Way, string, string][] = [
    ['merge', t('Create a merge commit'), t('All commits from this branch will be added to the base branch via a merge commit.')],
    ['squash', t('Squash and merge'), t('The commits from this branch will be combined into one commit in the base branch.')],
    ['rebase', t('Rebase and merge'), t('The commits from this branch will be rebased and added to the base branch.')],
  ]
  const conflicting = open && d.mergeable.toUpperCase() === 'CONFLICTING'
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {open && !d.draft && (
          <div className="flex h-7 overflow-hidden rounded-md bg-foreground text-background">
            <button type="button" onClick={() => setConfirm(way)} className="flex items-center gap-1.5 px-3 text-[12px] font-medium hover:opacity-85">
              <GitMerge className="size-3.5" />
              {wayWord}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label={t('Merge options')} className="flex w-7 items-center justify-center border-l border-background/25 hover:opacity-85">
                  <ChevronDown className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-w-[520px]">
                {ways.map(([id, label, detail]) => (
                  <DropdownMenuItem key={id} onSelect={() => setWay(id)} className="items-start gap-3 py-2">
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-[13px]">{label}</span>
                      <span className="text-[12px] text-muted-foreground">{detail}</span>
                    </span>
                    <CheckIcon className={cn('mt-1 size-3.5', way === id ? 'opacity-100' : 'opacity-0')} />
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {open && (d.draft ? <Outline label={t('Ready for review')} Icon={GitPullRequest} onClick={() => setConfirm('ready')} /> : <Outline label={t('Convert to draft')} Icon={GitPullRequestDraft} onClick={() => setConfirm('draft')} />)}
        {open && <Outline label={t('Close pull request')} Icon={GitPullRequestClosed} danger onClick={() => setConfirm('close')} />}
        {!open && !merged && <Outline label={t('Reopen pull request')} Icon={GitPullRequest} onClick={() => setConfirm('reopen')} />}
        <Outline label={t('Ask')} Icon={MessageSquare} onClick={() => fixWithAgent(tf('About pull request {} ({}): ', d.url, d.title), undefined, localRoot(repo))} />
        <button
          type="button"
          onClick={() => d.url && void window.sophon.openExternal(d.url)}
          className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] whitespace-nowrap text-muted-foreground hover:bg-foreground/[0.06]"
        >
          <ExternalLink className="size-3.5" />
          {t('Review on GitHub')}
        </button>
        {busy && <Loading size={16} />}
      </div>
      {conflicting && <p className="text-[12px] text-warning">{t('This branch has conflicts: resolve them before merging')}</p>}
      {confirm && <Confirm action={confirm} d={d} onCancel={() => setConfirm(null)} onConfirm={() => {
        setConfirm(null)
        act(repo, d.number, confirm)
      }} />}
    </div>
  )
}

/** The question an action asks before it is done. */
function Confirm({ action, d, onCancel, onConfirm }: { action: Action; d: Detail; onCancel: () => void; onConfirm: () => void }) {
  const [title, detail, word] = actionCopy(action, d.base, d.head)
  const tone =
    action === 'close'
      ? 'bg-destructive/[0.18] text-destructive hover:bg-destructive/[0.28]'
      : action === 'merge' || action === 'squash' || action === 'rebase'
        ? 'bg-success/[0.18] text-success hover:bg-success/[0.28]'
        : 'bg-foreground/[0.10] text-foreground hover:bg-foreground/[0.16]'
  return (
    <div role="alertdialog" aria-label={title} className="flex max-w-[380px] flex-col gap-1 rounded-lg border border-foreground/[0.16] bg-popover p-3">
      <p className="text-[12px] font-medium">{title}</p>
      <p className="text-[12px] text-muted-foreground">{detail}</p>
      <div className="flex justify-end gap-2 pt-2">
        <Button variant="ghost" size="sm" className="h-7" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <button type="button" onClick={onConfirm} className={cn('h-7 rounded-md px-3 text-[12px] font-medium', tone)}>
          {word}
        </button>
      </div>
    </div>
  )
}

/** The head's tabs, underlined while picked; Checks with how they went. */
function Tabs({ tab, setTab, checks }: { tab: Tab; setTab: (t: Tab) => void; checks?: Check[] }) {
  const mark: [LucideIcon, string] | null =
    !checks || checks.length === 0
      ? null
      : checks.some((c) => c.state === 'failed')
        ? [CircleX, 'text-destructive']
        : checks.some((c) => c.state === 'running')
          ? [LoaderCircle, 'text-warning']
          : [CircleCheck, 'text-success']
  const item = (id: Tab, label: string) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={tab === id}
      onClick={() => setTab(id)}
      className="flex h-9 flex-col justify-end rounded-lg hover:bg-foreground/[0.06]"
    >
      <span className="flex flex-1 items-center gap-1.5">
        <span className={cn('text-[12px] font-medium', tab === id ? 'text-foreground' : 'text-muted-foreground')}>{label}</span>
        {id === 'checks' && mark && (() => {
          const [Icon, tone] = mark
          return <Icon className={cn('size-3', tone)} />
        })()}
      </span>
      <span className={cn('h-0.5 rounded-[1px]', tab === id ? 'bg-foreground' : 'bg-transparent')} />
    </button>
  )
  return (
    <div role="tablist" className="flex gap-4">
      {item('summary', t('Summary'))}
      {item('code', t('Code'))}
      {item('checks', t('Checks'))}
    </div>
  )
}

function Summary({ repo, d }: { repo: string; d: Detail }) {
  const body = d.body.trim()
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1024px] flex-col gap-5 px-8 pt-5 pb-8">
        {d.labels.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {d.labels.map((l) => (
              <LabelChip key={l} name={l} />
            ))}
          </div>
        )}
        {body ? <Markdown text={body} className="text-[15px] leading-6" /> : <p className="text-[12px] text-muted-foreground">{t('No description')}</p>}
        {d.comments.length > 0 && (
          <div className="flex flex-col gap-3 border-t pt-2">
            <p className="pt-2 text-[11px] font-medium text-muted-foreground">{tf('{} comments', d.comments.length)}</p>
            <div className="flex flex-col gap-4">
              {d.comments.map((c, i) => (
                <CommentView key={`${c.at}-${i}`} c={c} />
              ))}
            </div>
          </div>
        )}
        <CommentForm repo={repo} number={d.number} />
      </div>
    </div>
  )
}

/** A comment or a review of the conversation. */
function CommentView({ c }: { c: Comment }) {
  const review =
    c.review === 'APPROVED'
      ? [t('approved'), 'text-success']
      : c.review === 'CHANGES_REQUESTED'
        ? [t('requested changes'), 'text-destructive']
        : c.review === 'COMMENTED'
          ? [t('reviewed'), 'text-muted-foreground']
          : null
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Person login={c.author} size={20} />
        {review && <span className={cn('text-[12px] font-medium', review[1])}>{review[0]}</span>}
        <span className="text-[11px] text-muted-foreground/70">{agoLong(c.at)}</span>
      </div>
      {c.body.trim() && <Markdown text={c.body.trim()} className="ml-7 text-[12px] leading-[21px]" />}
    </div>
  )
}

/** A comment to add, sent as the signed-in user. */
function CommentForm({ repo, number }: { repo: string; number: number }) {
  const [words, setWords] = useState('')
  const send = () => {
    if (!words.trim()) return
    comment(repo, number, words)
    setWords('')
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      send()
    }
  }
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <textarea
        value={words}
        onChange={(e) => setWords(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t('Leave a comment')}
        aria-label={t('Leave a comment')}
        className="selectable min-h-14 resize-none bg-transparent text-[12px] outline-none placeholder:text-muted-foreground"
      />
      <div className="flex justify-end">
        <Button variant="secondary" size="sm" onClick={send}>
          <MessageSquare />
          {t('Comment')}
        </Button>
      </div>
    </div>
  )
}

/** The diff, asked for the first time Code opens: old beside new. */
function Code({ repo, number }: { repo: string; number: number }) {
  const key = `diff:${repo}#${number}`
  const answer = useGithub((s) => s.data[key])
  useEffect(() => loadDiff(repo, number), [repo, number])
  const patch = answer?.ok && typeof answer.value.patch === 'string' ? answer.value.patch : ''
  const files = useMemo(() => parsePatch(patch), [patch])
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  if (!answer) return <Message>{t('Loading changes…')}</Message>
  if (!answer.ok) return <Failure message={answer.error} />
  if (!patch.trim()) return <Message>{t('No changes')}</Message>
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-8 py-4">
      {answer.value.truncated === true && <p className="mb-2 text-[12px] text-warning">{t('This diff is long and was cut: GitHub has all of it')}</p>}
      {files.map((f) => {
        const open = !folded[f.path]
        return (
          <section key={f.path} data-file={f.path}>
            <button
              type="button"
              onClick={() => setFolded((s) => ({ ...s, [f.path]: open }))}
              className="flex h-[22px] w-full items-center gap-2 bg-muted px-2 font-mono text-[12.5px]"
            >
              {open ? <ChevronDown className="size-3 text-muted-foreground" /> : <ChevronRight className="size-3 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate text-left">{f.path}</span>
              <span className="text-success">+{f.additions}</span>
              <span className="text-destructive">−{f.deletions}</span>
            </button>
            {open && (
              <div className="pt-5">
                <DiffView file={f} layout="split" />
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

function CheckRow({ c }: { c: Check }) {
  const [Icon, tone, word]: [LucideIcon, string, string] =
    c.state === 'passed'
      ? [CircleCheck, 'text-success', t('Passed')]
      : c.state === 'failed'
        ? [CircleX, 'text-destructive', t('Failed')]
        : c.state === 'running'
          ? [CircleDot, 'text-warning', t('Running')]
          : [Minus, 'text-muted-foreground/60', t('Skipped')]
  return (
    <button
      type="button"
      onClick={() => c.url && void window.sophon.openExternal(c.url)}
      className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-foreground/[0.04] [&+&]:border-t"
    >
      <Icon className={cn('size-[15px] shrink-0', tone)} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] font-medium">{c.name}</span>
        {c.workflow && <span className="block text-[11px] text-muted-foreground">{c.workflow}</span>}
      </span>
      <span className={cn('text-[11px]', tone)}>{word}</span>
      {c.url && <ExternalLink className="size-3 text-muted-foreground/60" />}
    </button>
  )
}

function Checks({ repo, d, checks, agent }: { repo: string; d: Detail; checks?: Check[]; agent?: string }) {
  if (!checks) return <Message>{t('Loading checks…')}</Message>
  if (checks.length === 0) return <Message>{t('No checks reported')}</Message>
  const failing = checks.filter((c) => c.state === 'failed')
  const root = localRoot(repo)
  // Somewhere to work on it: the conversation it came from, or its project here.
  const canFix = !!agent || !!root
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="flex flex-col gap-3 px-8 pt-5 pb-8">
        {failing.length > 0 && (
          <div className="flex items-center gap-3 rounded-lg bg-destructive/[0.08] p-3">
            <CircleX className="size-4 text-destructive" />
            <span className="flex-1 text-[12px]">{tf('{} checks failing', failing.length)}</span>
            {canFix && (
              <Button size="sm" onClick={() => fixWithAgent(fixPrompt(repo, d, failing), agent, root)}>
                <Sparkles />
                {t('Fix with agent')}
              </Button>
            )}
          </div>
        )}
        <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
          {checks.map((c, i) => (
            <CheckRow key={`${c.name}-${i}`} c={c} />
          ))}
        </div>
      </div>
    </div>
  )
}

/** The pull request's page (opened from a conversation, or a link): Back, then the pull request. */
export function PullRequestPage({ params }: { params?: Record<string, string> }) {
  const repo = params?.repo ?? ''
  const number = Number(params?.number ?? 0)
  const agent = params?.agent
  const known = useApp((s) => (agent ? s.agents[agent] : undefined))
  useEffect(() => {
    if (repo && number && !useGithub.getState().data[`view:${repo}#${number}`]) refreshPullRequest(repo, number)
  }, [repo, number])
  const back = () => (known ? openAgent(known.id) : openInbox())
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-11 shrink-0" />
      <div className="mx-auto flex min-h-0 w-full max-w-[1100px] flex-1 flex-col px-6">
        <div className="flex items-center">
          <Button variant="ghost" size="icon-sm" className="no-drag text-muted-foreground" aria-label={t('Back')} title={t('Back')} onClick={back}>
            <ArrowLeft />
          </Button>
        </div>
        {repo && number > 0 ? <PullRequestView key={`${repo}#${number}`} repo={repo} number={number} agent={agent} /> : <Failure message={t('Not a pull request')} />}
      </div>
    </div>
  )
}
