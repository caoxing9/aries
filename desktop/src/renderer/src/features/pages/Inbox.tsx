// Pull requests, the inbox: the pull requests that involve the user, from
// this computer's `gh`, in a list with its filters, the one picked beside it
// with its summary, code and checks, its actions (merge, draft, close) and
// "Fix with agent" when its checks fail. After monocode's GitHub inbox.

import {
  ArrowLeft,
  Check,
  CheckCheck,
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
  ListFilter,
  LoaderCircle,
  MessageSquare,
  Minus,
  RotateCw,
  Search,
  Sparkles,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { isZh, t, tf } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { notify, openAgent, showNewWorkspace, showPage, useApp } from '@/store/app'
import { Card, Spinner, Textarea } from '@/components/blocks'
import { DiffView } from '../review/DiffView'
import { Markdown } from '../timeline/Markdown'
import { agoLong } from './dialogLib'
import type { GithubOp } from '../../../../shared/github'

type Json = Record<string, unknown>

import {
  type CheckRow,
  checksOf,
  type Detail,
  detailOf,
  fixPrompt,
  INBOX_PAGE,
  inboxOf,
  type InboxItem,
  parsePatch,
  STATES,
} from './github'

const s = (v: unknown, k: string): string => (typeof (v as Json)?.[k] === 'string' ? ((v as Json)[k] as string) : '')

// ---------------------------------------------------------------------------
// The store

interface Filters {
  /** Open, draft, merged, closed. */
  status: [boolean, boolean, boolean, boolean]
  hidden: string[]
  time: 'all' | 'day' | 'week' | 'month'
  reviewOnly: boolean
  query: string
}

const NO_FILTERS: Filters = {
  status: [false, false, false, false],
  hidden: [],
  time: 'all',
  reviewOnly: false,
  query: '',
}
const narrowed = (f: Filters) => f.status.some(Boolean) || f.hidden.length > 0 || f.time !== 'all' || f.reviewOnly

function statesOf(f: Filters): string[] {
  const [open, draft, merged, closed] = f.status
  if (!(open || draft || merged || closed)) return [...STATES]
  return [...(open || draft ? ['open'] : []), ...(merged ? ['merged'] : []), ...(closed ? ['closed'] : [])]
}

function shows(f: Filters, item: InboxItem, now = Date.now()): boolean {
  const [open, draft, merged, closed] = f.status
  if (open || draft || merged || closed) {
    const ok = item.state === 'merged' ? merged : item.state === 'closed' ? closed : item.draft ? draft : open
    if (!ok) return false
  }
  if (f.hidden.some((r) => r.toLowerCase() === item.repo.toLowerCase()) || (f.reviewOnly && !item.reviewRequested))
    return false
  const span = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000, all: 0 }[f.time]
  const at = Date.parse(item.updatedAt)
  if (span && Number.isFinite(at) && now - at > span) return false
  const q = f.query.trim().toLowerCase()
  return (
    !q ||
    item.title.toLowerCase().includes(q) ||
    item.repo.toLowerCase().includes(q) ||
    `#${item.number}`.includes(q) ||
    item.author.toLowerCase().includes(q)
  )
}

type Answer = { ok: true; value: Json } | { ok: false; error: string }

interface InboxState {
  data: Record<string, Answer>
  loading: Record<string, boolean>
  filters: Filters
  selected: [string, number] | null
  limits: Record<string, number>
  /** `repo#number` → its `updatedAt` when last seen: one updated since is new again. */
  seen: Record<string, string>
}

const CACHE = 'aries.github-inbox'
const SEEN = 'aries.github-seen'
const read = <T,>(key: string, fallback: T): T => {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback
  } catch {
    return fallback
  }
}

export const useInbox = create<InboxState>(() => ({
  data: typeof localStorage === 'undefined' ? {} : read<Record<string, Answer>>(CACHE, {}),
  loading: {},
  filters: NO_FILTERS,
  selected: null,
  limits: {},
  seen: typeof localStorage === 'undefined' ? {} : read<Record<string, string>>(SEEN, {}),
}))
const get = useInbox.getState
const set = useInbox.setState

const keyOf = (op: GithubOp): string =>
  op.op === 'inbox'
    ? `inbox:${op.state}`
    : `${op.op === 'act' || op.op === 'comment' ? 'view' : op.op}:${op.repo}#${op.number}`

async function fetchOp(op: GithubOp): Promise<void> {
  const key = keyOf(op)
  set((st) => ({ loading: { ...st.loading, [key]: true } }))
  const answer: Answer = window.aries?.github
    ? await window.aries.github(op)
    : { ok: false, error: 'GitHub is not available here' }
  set((st) => {
    const data = {
      ...st.data,
      [key]: answer.ok || !st.data[key]?.ok || op.op === 'inbox' || op.op === 'view' ? answer : st.data[key],
    }
    if (!answer.ok && (op.op === 'act' || op.op === 'comment') && st.data[key]?.ok) {
      data[key] = st.data[key]
      notify(answer.error, 'error')
    }
    return { data, loading: { ...st.loading, [key]: false } }
  })
  if (key.startsWith('inbox:') && answer.ok) {
    const kept = Object.fromEntries(Object.entries(get().data).filter(([k, v]) => k.startsWith('inbox:') && v.ok))
    localStorage.setItem(CACHE, JSON.stringify(kept))
  }
}

const roots = () => Object.values(useApp.getState().projects).map((p) => p.rootPath)

export function refreshInbox(): void {
  for (const state of statesOf(get().filters))
    void fetchOp({ op: 'inbox', roots: roots(), state, limit: get().limits[state] ?? INBOX_PAGE })
}

function setFilters(f: (old: Filters) => Filters): void {
  set((st) => ({ filters: f(st.filters) }))
  for (const state of statesOf(get().filters)) {
    const key = `inbox:${state}`
    if (!get().data[key] && !get().loading[key])
      void fetchOp({ op: 'inbox', roots: roots(), state, limit: get().limits[state] ?? INBOX_PAGE })
  }
}

export function inboxItems(st: Pick<InboxState, 'data' | 'filters'> = get()): InboxItem[] {
  const out: InboxItem[] = []
  for (const state of statesOf(st.filters)) {
    const a = st.data[`inbox:${state}`]
    if (!a?.ok) continue
    for (const item of inboxOf(a.value).items) {
      const it = item.state ? item : { ...item, state }
      if (!out.some((i) => i.repo === it.repo && i.number === it.number)) out.push(it)
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export const unseen = (seen: Record<string, string>, item: InboxItem): boolean => {
  const at = seen[`${item.repo}#${item.number}`]
  return !at || at < item.updatedAt
}

function markSeen(items: InboxItem[]): void {
  set((st) => {
    const seen = { ...st.seen }
    for (const i of items) seen[`${i.repo}#${i.number}`] = i.updatedAt
    localStorage.setItem(SEEN, JSON.stringify(seen))
    return { seen }
  })
}

function refreshPullRequest(repo: string, number: number): void {
  void fetchOp({ op: 'view', repo, number })
  void fetchOp({ op: 'checks', repo, number })
}

function select(repo: string, number: number): void {
  const now = get().selected
  if (now && now[0] === repo && now[1] === number) return
  set({ selected: [repo, number] })
  if (!get().data[`view:${repo}#${number}`]) refreshPullRequest(repo, number)
}

function act(repo: string, number: number, action: string): void {
  void fetchOp({ op: 'act', repo, number, action })
  // What its checks and the inbox say may change with it.
  setTimeout(() => {
    void fetchOp({ op: 'checks', repo, number })
    refreshInbox()
  }, 4000)
}

/** The project folder here of `repo`, as the inbox found it. */
function localRoot(repo: string): string | undefined {
  for (const state of STATES) {
    const a = get().data[`inbox:${state}`]
    if (!a?.ok) continue
    const { local } = inboxOf(a.value)
    const found = Object.entries(local).find(([r]) => r.toLowerCase() === repo.toLowerCase())
    if (found) return found[1]
  }
  return undefined
}

/** "Fix with agent" and "Ask": the prompt goes into a new conversation's composer, in the repository's project here. */
function fixWithAgent(prompt: string, root?: string): void {
  const project = root ? Object.values(useApp.getState().projects).find((p) => p.rootPath === root) : undefined
  useApp.setState((st) => ({ drafts: { ...st.drafts, new: prompt } }))
  showNewWorkspace(project?.id)
}

/** Whether a pull request in the inbox changed since it was seen (the sidebar's More dot). */
export function useInboxUnseen(): boolean {
  return useInbox((st) => inboxItems(st).some((i) => unseen(st.seen, i)))
}

// ---------------------------------------------------------------------------
// The page

const VIOLET = 'text-[#8250df] dark:text-[#a78bfa]'

function statusMark(state: string, draft: boolean): [ReactNode, string, string] {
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

function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('fill-current', className)}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  )
}

function Chip({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'warning' }) {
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

const LabelChip = ({ name }: { name: string }) => (
  <span className="inline-flex h-[18px] max-w-[120px] items-center truncate rounded-full bg-foreground/6 px-1.5 text-[11px] text-muted-foreground">
    {name}
  </span>
)

function InboxCard({ item, on, isUnseen }: { item: InboxItem; on: boolean; isUnseen: boolean }) {
  const [glyph, tone] = statusMark(item.state, item.draft)
  return (
    <button
      type="button"
      onClick={() => {
        markSeen([item])
        select(item.repo, item.number)
      }}
      className={cn('flex w-full flex-col rounded-md px-2.5 py-2 text-left hover:bg-accent', on && 'bg-accent')}
    >
      <span className="flex w-full items-center gap-1.5">
        <GithubMark className="size-[13px] text-foreground" />
        <span className={cn('[&_svg]:size-3', tone)}>{glyph}</span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
          {t('Pull request')} · #{item.number}
        </span>
        <span className="text-[11.5px] text-muted-foreground/70">{agoLong(item.updatedAt)}</span>
        {isUnseen && <span className="size-1.5 rounded-full bg-[#3b82f6] dark:bg-[#60a5fa]" />}
      </span>
      <span className="mt-1 w-full truncate text-[13px] font-semibold">{item.title}</span>
      <span className="mt-1 flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground/70">{item.repo}</span>
        {item.reviewRequested && <Chip tone="warning">{t('Review requested')}</Chip>}
        <span className="flex shrink-0 gap-1">
          {item.labels.slice(0, 2).map((l) => (
            <LabelChip key={l} name={l} />
          ))}
        </span>
      </span>
    </button>
  )
}

function FilterItem({ label, checked, onClick }: { label: string; checked: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
    >
      <span className="min-w-0 flex-1 truncate text-[13px]">{label}</span>
      <Check className={cn('size-3.5', !checked && 'opacity-0')} />
    </button>
  )
}

function FiltersMenu({ filters, repos }: { filters: Filters; repos: string[] }) {
  const active = narrowed(filters)
  const section = (words: string) => (
    <div className="px-2 pt-2 pb-0.5 text-[10px] font-semibold tracking-wide text-muted-foreground/70 uppercase">
      {words}
    </div>
  )
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('Filter inbox')}
          title={t('Filter inbox')}
          className={cn(
            'flex size-[26px] items-center justify-center rounded-md hover:bg-accent data-[state=open]:bg-accent',
            active && 'bg-accent',
          )}
        >
          <ListFilter className={cn('size-[13px]', active ? 'text-foreground' : 'text-muted-foreground')} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="scroll-thin max-h-[480px] w-60 overflow-y-auto p-1">
        <FilterItem
          label={t('Asks for my review')}
          checked={filters.reviewOnly}
          onClick={() => setFilters((f) => ({ ...f, reviewOnly: !f.reviewOnly }))}
        />
        {section(t('Status'))}
        {[t('Open'), t('Draft'), t('Merged'), t('Closed')].map((word, i) => (
          <FilterItem
            key={word}
            label={word}
            checked={filters.status[i]}
            onClick={() =>
              setFilters((f) => {
                const status = [...f.status] as Filters['status']
                status[i] = !status[i]
                return { ...f, status }
              })
            }
          />
        ))}
        {section(t('Updated'))}
        {(
          [
            ['all', t('Any time')],
            ['day', t('Today')],
            ['week', t('This week')],
            ['month', t('This month')],
          ] as const
        ).map(([key, word]) => (
          <FilterItem
            key={key}
            label={word}
            checked={filters.time === key}
            onClick={() => setFilters((f) => ({ ...f, time: key }))}
          />
        ))}
        {repos.length > 0 && section(t('Repositories'))}
        {repos.map((repo) => {
          const hidden = filters.hidden.some((h) => h.toLowerCase() === repo.toLowerCase())
          return (
            <FilterItem
              key={repo}
              label={repo}
              checked={!hidden}
              onClick={() =>
                setFilters((f) => ({
                  ...f,
                  hidden: hidden ? f.hidden.filter((h) => h.toLowerCase() !== repo.toLowerCase()) : [...f.hidden, repo],
                }))
              }
            />
          )
        })}
        {active && (
          <>
            <div className="my-1 h-px bg-foreground/8" />
            <button
              type="button"
              onClick={() => setFilters((f) => ({ ...NO_FILTERS, query: f.query }))}
              className="flex h-7 w-full items-center justify-center rounded-md text-[13px] text-muted-foreground hover:bg-accent"
            >
              {t('Clear filters')}
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}

function InboxPage() {
  const data = useInbox((st) => st.data)
  const loadingMap = useInbox((st) => st.loading)
  const filters = useInbox((st) => st.filters)
  const selected = useInbox((st) => st.selected)
  const seen = useInbox((st) => st.seen)
  useEffect(() => refreshInbox(), [])

  const all = useMemo(() => inboxItems({ data, filters }), [data, filters])
  const shown = useMemo(() => all.filter((i) => shows(filters, i)), [all, filters])
  const repos = useMemo(
    () => [...new Set(all.map((i) => i.repo))].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    [all],
  )
  const loading = Object.entries(loadingMap).some(([k, v]) => v && k.startsWith('inbox:'))
  const answered = STATES.some((st) => data[`inbox:${st}`])
  const anyUnseen = shown.some((i) => unseen(seen, i))

  // The first shows at once, as the list comes.
  useEffect(() => {
    if (shown.length && !(selected && shown.some((i) => i.repo === selected[0] && i.number === selected[1]))) {
      markSeen([shown[0]])
      select(shown[0].repo, shown[0].number)
    }
  }, [shown, selected])

  let listBody: ReactNode
  if (!shown.length) {
    if (!answered && loading)
      listBody = (
        <div className="flex justify-center py-8">
          <Spinner className="size-[18px]" />
        </div>
      )
    else {
      const failed = STATES.map((st) => data[`inbox:${st}`]).find((a) => a && !a.ok)
      const words =
        failed && !failed.ok
          ? failed.error
          : narrowed(filters) || filters.query.trim()
            ? t('No pull requests match these filters')
            : t('No pull requests involve you')
      listBody = <p className="px-3 py-2 text-[13px] text-muted-foreground">{words}</p>
    }
  } else
    listBody = (
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-0.5 p-1.5">
          {shown.map((item) => (
            <InboxCard
              key={`${item.repo}#${item.number}`}
              item={item}
              on={!!selected && selected[0] === item.repo && selected[1] === item.number}
              isUnseen={unseen(seen, item)}
            />
          ))}
        </div>
      </div>
    )

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-[340px] shrink-0 flex-col border-r">
        <div className="drag flex h-10 shrink-0 items-center border-b px-2 pl-[calc(var(--titlebar-inset,0px)+0.5rem)]">
          <div className="no-drag flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md bg-accent">
            <GithubMark className="size-3.5" />
            <span className="text-[13px] font-medium">GitHub</span>
          </div>
        </div>
        <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
          <Search className="ml-1.5 size-[13px] shrink-0 text-muted-foreground/70" />
          <input
            value={filters.query}
            onChange={(e) => {
              const query = e.target.value
              set((st) => ({ filters: { ...st.filters, query } }))
            }}
            placeholder={t('Filter inbox')}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent px-1.5 text-[13px] outline-none placeholder:text-muted-foreground/70"
          />
          <FiltersMenu filters={filters} repos={repos} />
          <button
            type="button"
            aria-label={t('Mark all as read')}
            title={t('Mark all as read')}
            onClick={() => anyUnseen && markSeen(shown)}
            className={cn(
              'flex size-[26px] items-center justify-center rounded-md hover:bg-accent',
              !anyUnseen && 'opacity-35',
            )}
          >
            <CheckCheck className="size-3.5 text-muted-foreground" />
          </button>
          <button
            type="button"
            aria-label={t('Refresh')}
            title={t('Refresh')}
            onClick={refreshInbox}
            className="flex size-[26px] items-center justify-center rounded-md hover:bg-accent"
          >
            {loading ? <Spinner className="size-[13px]" /> : <RotateCw className="size-[13px] text-muted-foreground" />}
          </button>
        </div>
        {listBody}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="drag h-10 shrink-0" />
        {selected && <PullRequest key={`${selected[0]}#${selected[1]}`} repo={selected[0]} number={selected[1]} />}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// One pull request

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

function Head({ repo, d }: { repo: string; d: Detail }) {
  const [glyph, tone, state] = statusMark(d.state, d.draft)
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
      <div className="flex items-center gap-1.5 text-[13px]">
        <GithubMark className="size-3.5 text-muted-foreground" />
        <span className="text-muted-foreground">
          {t('Pull request')} #{d.number}
        </span>
        <span className={cn('[&_svg]:size-[13px]', tone)}>{glyph}</span>
        <span className={cn('font-medium', tone)}>{state}</span>
        <span className="truncate text-muted-foreground">{repo}</span>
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

function Actions({ repo, d, busy }: { repo: string; d: Detail; busy: boolean }) {
  const [confirm, setConfirm] = useState<string | null>(null)
  const [way, setWay] = useState<'merge' | 'squash' | 'rebase'>('merge')
  const open = d.state.toLowerCase() === 'open'
  const merged = d.state.toLowerCase() === 'merged'
  const wayWord =
    way === 'squash' ? t('Squash and merge') : way === 'rebase' ? t('Rebase and merge') : t('Merge pull request')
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
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {open && !d.draft && (
          <div className="flex h-7 overflow-hidden rounded-md bg-foreground text-background">
            <button
              type="button"
              onClick={() => setConfirm(way)}
              className="flex items-center gap-1.5 px-3 text-[13px] font-medium hover:opacity-85"
            >
              <GitMerge className="size-3.5" />
              {wayWord}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('Merge options')}
                  className="flex w-7 items-center justify-center border-l border-background/25"
                >
                  <ChevronDown className="size-3" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-80">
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
        {open &&
          (d.draft ? (
            <Outline label={t('Ready for review')} icon={<GitPullRequest />} onClick={() => setConfirm('ready')} />
          ) : (
            <Outline label={t('Convert to draft')} icon={<GitPullRequestDraft />} onClick={() => setConfirm('draft')} />
          ))}
        {open && (
          <Outline
            label={t('Close pull request')}
            icon={<GitPullRequestClosed />}
            danger
            onClick={() => setConfirm('close')}
          />
        )}
        {!open && !merged && (
          <Outline label={t('Reopen pull request')} icon={<GitPullRequest />} onClick={() => setConfirm('reopen')} />
        )}
        <Outline
          label={t('Ask')}
          icon={<MessageSquare />}
          onClick={() => fixWithAgent(tf('About pull request {} ({}): ', d.url, d.title), localRoot(repo))}
        />
        <button
          type="button"
          onClick={() => void window.aries.openExternal(d.url)}
          className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent"
        >
          <ExternalLink className="size-3.5" />
          {t('Review on GitHub')}
        </button>
        {busy && <Spinner className="size-4" />}
      </div>
      {conflicting && (
        <p className="text-[13px] text-warning">{t('This branch has conflicts: resolve them before merging')}</p>
      )}
      {confirm &&
        (() => {
          const [title, detail, word] = actionCopy(confirm, d.base, d.head)
          const tone =
            confirm === 'close'
              ? 'bg-destructive/18 text-destructive hover:bg-destructive/28'
              : ['merge', 'squash', 'rebase'].includes(confirm)
                ? 'bg-success/18 text-success hover:bg-success/28'
                : 'bg-foreground/18 text-foreground hover:bg-foreground/28'
          return (
            <div className="flex max-w-[380px] flex-col gap-1 rounded-lg border border-foreground/15 bg-popover p-3">
              <span className="text-[13px] font-medium">{title}</span>
              <span className="text-[13px] text-muted-foreground">{detail}</span>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                  {t('Cancel')}
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirm(null)
                    act(repo, d.number, confirm)
                  }}
                  className={cn('h-7 rounded-md px-3 text-[13px] font-medium', tone)}
                >
                  {word}
                </button>
              </div>
            </div>
          )
        })()}
    </div>
  )
}

function Message({ children }: { children: ReactNode }) {
  return <div className="flex justify-center py-8 text-center text-[14px] text-muted-foreground">{children}</div>
}

function Failure({ words }: { words: string }) {
  return (
    <div className="flex flex-col items-center gap-2 py-6">
      <CircleAlert className="size-5 text-destructive" />
      <p className="max-w-[520px] text-center text-[13px] text-destructive">{words}</p>
    </div>
  )
}

function Summary({ d }: { d: Detail }) {
  const [words, setWords] = useState('')
  const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(d.url)?.[1] ?? ''
  const send = () => {
    if (!words.trim() || !repo) return
    void fetchOp({ op: 'comment', repo, number: d.number, body: words })
    setWords('')
  }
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
        {d.body.trim() ? (
          <Markdown text={d.body.trim()} className="selectable text-[14.5px] leading-6" />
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
                  <div key={i} className="flex flex-col gap-1.5">
                    <div className="flex items-center gap-2">
                      <Person login={c.author} size={20} />
                      {review && <span className={cn('text-[13px] font-medium', review[1])}>{review[0]}</span>}
                      <span className="text-[11.5px] text-muted-foreground/70">{agoLong(c.at)}</span>
                    </div>
                    {c.body.trim() && (
                      <Markdown text={c.body.trim()} className="selectable ml-7 text-[13px] leading-[21px]" />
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
                send()
              }
            }}
            placeholder={t('Leave a comment')}
            className="min-h-14 resize-none border-0 p-0 shadow-none focus-visible:ring-0"
          />
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" onClick={send}>
              <MessageSquare />
              {t('Comment')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function Code({ repo, number }: { repo: string; number: number }) {
  const key = `diff:${repo}#${number}`
  const answer = useInbox((st) => st.data[key])
  useEffect(() => {
    if (!get().data[key] && !get().loading[key]) void fetchOp({ op: 'diff', repo, number })
  }, [key, repo, number])
  const files = useMemo(() => (answer?.ok ? parsePatch(s(answer.value, 'patch')) : []), [answer])
  if (!answer) return <Message>{t('Loading changes…')}</Message>
  if (!answer.ok) return <Failure words={answer.error} />
  if (!files.length) return <Message>{t('No changes')}</Message>
  return (
    <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-8 py-4">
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
          <DiffView file={f} layout="split" />
        </div>
      ))}
    </div>
  )
}

function Checks({ repo, d, checks }: { repo: string; d: Detail; checks: CheckRow[] | null }) {
  if (!checks) return <Message>{t('Loading checks…')}</Message>
  if (!checks.length) return <Message>{t('No checks reported')}</Message>
  const failing = checks.filter((c) => c.state === 'failed')
  const root = localRoot(repo)
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="flex flex-col gap-3 px-8 pt-5 pb-8">
        {failing.length > 0 && (
          <div className="flex items-center gap-3 rounded-lg bg-destructive/8 p-3">
            <CircleX className="size-4 text-destructive" />
            <span className="flex-1 text-[13px]">{tf('{} checks failing', failing.length)}</span>
            {root && (
              <Button size="sm" onClick={() => fixWithAgent(fixPrompt(repo, d, failing), root)}>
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
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/60 [&+&]:border-t"
              >
                <span className={cn('[&_svg]:size-[15px]', tone)}>{glyph}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{c.name}</span>
                  {c.workflow && <span className="block text-[11.5px] text-muted-foreground">{c.workflow}</span>}
                </span>
                <span className={cn('text-[11.5px]', tone)}>{word}</span>
                {c.url && <ExternalLink className="size-3 text-muted-foreground/60" />}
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

export function PullRequest({ repo, number }: { repo: string; number: number }) {
  const answer = useInbox((st) => st.data[`view:${repo}#${number}`])
  const busy = useInbox((st) => !!st.loading[`view:${repo}#${number}`])
  const checksAnswer = useInbox((st) => st.data[`checks:${repo}#${number}`])
  const checks = checksAnswer?.ok ? checksOf(checksAnswer.value) : null
  const [tab, setTab] = useState<'summary' | 'code' | 'checks'>('summary')
  useEffect(() => {
    if (!get().data[`view:${repo}#${number}`]) refreshPullRequest(repo, number)
  }, [repo, number])
  if (!answer)
    return (
      <div className="flex justify-center pt-20">
        <Spinner className="size-5" />
      </div>
    )
  if (!answer.ok) return <Failure words={answer.error} />
  const d = detailOf(answer.value)
  const mark =
    !checks || !checks.length ? null : checks.some((c) => c.state === 'failed') ? (
      <CircleX className="size-3 text-destructive" />
    ) : checks.some((c) => c.state === 'running') ? (
      <LoaderCircle className="size-3 text-warning" />
    ) : (
      <CircleCheck className="size-3 text-success" />
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b">
        <div className="flex flex-col gap-2.5 px-8 pt-5">
          <Head repo={repo} d={d} />
          <Actions repo={repo} d={d} busy={busy} />
          <div className="flex gap-4">
            <Tab label={t('Summary')} on={tab === 'summary'} onClick={() => setTab('summary')} />
            <Tab label={t('Code')} on={tab === 'code'} onClick={() => setTab('code')} />
            <Tab label={t('Checks')} on={tab === 'checks'} lead={mark} onClick={() => setTab('checks')} />
          </div>
        </div>
      </div>
      {tab === 'summary' && <Summary d={d} />}
      {tab === 'code' && <Code repo={repo} number={number} />}
      {tab === 'checks' && <Checks repo={repo} d={d} checks={checks} />}
    </div>
  )
}

/** One pull request as a page of its own (`Screen::PullRequest`): Back, then it. */
function PullRequestPage({ params }: { params?: Record<string, string> }) {
  const repo = params?.repo ?? ''
  const number = Number(params?.number ?? 0)
  const back = () => (params?.agent ? openAgent(params.agent) : showPage('inbox'))
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="mx-auto flex min-h-0 w-full max-w-[1100px] flex-1 flex-col px-6">
        <div className="flex items-center">
          <Button variant="ghost" size="icon-sm" aria-label={t('Back')} title={t('Back')} onClick={back}>
            <ArrowLeft />
          </Button>
        </div>
        {repo && number > 0 && <PullRequest repo={repo} number={number} />}
      </div>
    </div>
  )
}

/** Opens pull request `repo#number` on a page of its own; `agent`: the conversation it was opened from. */
export function openPullRequest(repo: string, number: number, agent?: string): void {
  showPage('pull-request', { repo, number: String(number), ...(agent ? { agent } : {}) })
}

registerPage({ id: 'inbox', label: 'Pull requests', icon: <GitPullRequest />, component: InboxPage })
registerPage({ id: 'pull-request', label: 'Pull request', icon: <GitPullRequest />, component: PullRequestPage })
registerCommands([
  {
    id: 'page.inbox',
    label: 'Pull requests',
    group: 'Go to',
    keywords: ['github', 'pr', 'inbox', 'review'],
    run: () => showPage('inbox'),
  },
])
