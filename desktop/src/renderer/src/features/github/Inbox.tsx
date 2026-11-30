// The inbox (the NSH app's desktop `inbox_page`, after monocode's): the
// pull requests that involve the user, newest first, in a list with its
// source (GitHub), a search, filters, "all read" and refresh; the one
// picked beside it. A pull request updated since it was seen has a dot.

import { Check, CheckCheck, ListFilter, RotateCw, Search } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { ageOf, agoLong, type DeskInbox, type InboxItem, narrowed, noFilters, shows, STATES, unseen } from './model'
import { BLUE_DOT, GithubMark, LabelChip, Loading, ReviewRequested, statusMark } from './parts'
import { PullRequestView } from './PullRequest'
import { deskInboxItems, inboxOpened, markSeen, refreshDeskInbox, selectInbox, setFilters, useGithub } from './store'

/** A small square button of the toolbar, dimmed when it does nothing. */
function ToolButton({ label, enabled = true, onClick, children }: { label: string; enabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => enabled && onClick()}
      className={cn('flex size-[26px] items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06]', !enabled && 'opacity-35')}
    >
      {children}
    </button>
  )
}

/** The inbox's filters: asked to review, the states, how recent, the repositories. It stays open while things are picked. */
function FiltersMenu({ filters, all }: { filters: DeskInbox; all: InboxItem[] }) {
  const [open, setOpen] = useState(false)
  const active = narrowed(filters)
  const repos = useMemo(() => [...new Set(all.map((i) => i.repo))].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), [all])
  const section = (words: string) => <div className="px-2 pt-2 pb-0.5 text-[10px] font-semibold tracking-wide text-muted-foreground/70 uppercase">{words}</div>
  const item = (label: string, checked: boolean, onClick: () => void) => (
    <button
      key={label}
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onClick}
      className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-foreground/[0.06]"
    >
      <span className="min-w-0 flex-1 truncate text-[13px]">{label}</span>
      <Check className={cn('size-3.5', checked ? 'opacity-100' : 'opacity-0')} />
    </button>
  )
  const statuses = [t('Open'), t('Draft'), t('Merged'), t('Closed')]
  const times: [DeskInbox['time'], string][] = [
    ['all', t('Any time')],
    ['day', t('Today')],
    ['week', t('This week')],
    ['month', t('This month')],
  ]
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('Filter inbox')}
          title={t('Filter inbox')}
          className={cn(
            'flex size-[26px] items-center justify-center rounded-md hover:bg-foreground/[0.06]',
            (active || open) && 'bg-foreground/[0.06]',
            active ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          <ListFilter className="size-[13px]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className="w-60 gap-0 overflow-hidden p-0">
        <div className="scroll-thin max-h-[480px] overflow-y-auto p-1">
          {item(t('Asks for my review'), filters.reviewOnly, () => setFilters((f) => ({ ...f, reviewOnly: !f.reviewOnly })))}
          {section(t('Status'))}
          {statuses.map((word, i) =>
            item(word, filters.status[i], () =>
              setFilters((f) => {
                const status = [...f.status] as DeskInbox['status']
                status[i] = !status[i]
                return { ...f, status }
              }),
            ),
          )}
          {section(t('Updated'))}
          {times.map(([key, word]) => item(word, filters.time === key, () => setFilters((f) => ({ ...f, time: key }))))}
          {repos.length > 0 && section(t('Repositories'))}
          {repos.map((repo) =>
            item(repo, !filters.hidden.some((h) => h.toLowerCase() === repo.toLowerCase()), () =>
              setFilters((f) => {
                const at = f.hidden.findIndex((h) => h.toLowerCase() === repo.toLowerCase())
                return { ...f, hidden: at >= 0 ? f.hidden.filter((_, i) => i !== at) : [...f.hidden, repo] }
              }),
            ),
          )}
          {active && (
            <>
              <div className="my-1 h-px bg-foreground/[0.08]" />
              <button
                type="button"
                onClick={() => setFilters((f) => ({ ...noFilters(), query: f.query }))}
                className="flex h-7 w-full items-center justify-center rounded-md text-[13px] text-muted-foreground hover:bg-foreground/[0.06]"
              >
                {t('Clear filters')}
              </button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** A card of the inbox's list. */
function InboxCard({ item, on, isUnseen }: { item: InboxItem; on: boolean; isUnseen: boolean }) {
  const { Icon, tone } = statusMark(item.state, item.draft)
  return (
    <button
      type="button"
      data-pr={`${item.repo}#${item.number}`}
      aria-current={on || undefined}
      onClick={() => {
        markSeen([item])
        selectInbox(item.repo, item.number)
      }}
      className={cn('flex w-full flex-col rounded-md px-2.5 py-2 text-left hover:bg-foreground/[0.06]', on && 'bg-foreground/[0.06]')}
    >
      <span className="flex w-full items-center gap-1.5">
        <GithubMark className="size-[13px]" />
        <Icon className={cn('size-3 shrink-0', tone)} />
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
          {t('Pull request')} · #{item.number}
        </span>
        <span className="shrink-0 text-[11px] text-muted-foreground/70">{agoLong(item.updatedAt)}</span>
        {isUnseen && <span className={cn('size-1.5 shrink-0 rounded-full', BLUE_DOT)} />}
      </span>
      <span className="mt-1 w-full truncate text-[12px] font-semibold">{item.title}</span>
      <span className="mt-1 flex w-full items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/70">{item.repo}</span>
        {item.reviewRequested && <ReviewRequested />}
        <span className="flex shrink-0 gap-1">
          {item.labels.slice(0, 2).map((l) => (
            <LabelChip key={l} name={l} />
          ))}
        </span>
      </span>
    </button>
  )
}

function InboxPage() {
  useZh()
  const filters = useGithub((s) => s.filters)
  const data = useGithub((s) => s.data)
  const loading = useGithub((s) => Object.keys(s.loading).some((k) => k.startsWith('inbox:')))
  const selected = useGithub((s) => s.selected)
  const seen = useGithub((s) => s.seen)
  const all = useMemo(() => deskInboxItems({ data, filters }), [data, filters])
  const shown = useMemo(() => {
    const now = Date.now()
    return all.filter((i) => shows(filters, i, ageOf(i.updatedAt, now)))
  }, [all, filters])
  const anyUnseen = !!seen && shown.some((i) => unseen(seen, i))
  const answered = STATES.some((s) => data[`inbox:${s}`])

  useEffect(() => void inboxOpened(), [])

  // The first shows at once, as the list comes.
  useEffect(() => {
    if (!shown.length || !seen) return
    if (selected && shown.some((i) => i.repo === selected.repo && i.number === selected.number)) return
    // The first time, once every state has come: the newest of them all, not of the first to answer.
    if (!selected && loading) return
    markSeen([shown[0]])
    selectInbox(shown[0].repo, shown[0].number)
  }, [shown, selected, seen, loading])

  let list: ReactNode
  if (!shown.length) {
    if (!answered && loading) {
      list = (
        <div className="flex justify-center py-8">
          <Loading size={18} />
        </div>
      )
    } else {
      const failed = STATES.map((s) => data[`inbox:${s}`]).find((a) => a && !a.ok)
      const words =
        failed && !failed.ok
          ? t(failed.error)
          : narrowed(filters) || filters.query.trim()
            ? t('No pull requests match these filters')
            : t('No pull requests involve you')
      list = <p className={cn('px-3 py-2 text-[12px]', failed ? 'text-destructive' : 'text-muted-foreground')}>{words}</p>
    }
  } else {
    list = (
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-0.5 p-1.5">
          {shown.map((item) => (
            <InboxCard
              key={`${item.repo}#${item.number}`}
              item={item}
              on={selected?.repo === item.repo && selected.number === item.number}
              isUnseen={!!seen && unseen(seen, item)}
            />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col" data-page="inbox">
      <div className="drag h-11 shrink-0" />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[340px] shrink-0 flex-col border-r">
          {/* The source: GitHub. */}
          <div className="drag flex h-10 shrink-0 items-center border-b px-2">
            <div className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md bg-foreground/[0.06]">
              <GithubMark className="size-3.5" />
              <span className="text-[12px] font-medium">GitHub</span>
            </div>
          </div>
          {/* Search, filters, all read, refresh. */}
          <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
            <Search className="ml-1.5 size-[13px] shrink-0 text-muted-foreground/70" />
            <input
              value={filters.query}
              onChange={(e) => {
                const query = e.target.value
                setFilters((f) => ({ ...f, query }))
              }}
              placeholder={t('Filter inbox')}
              aria-label={t('Filter inbox')}
              className="h-7 min-w-0 flex-1 bg-transparent px-1.5 text-[12px] outline-none placeholder:text-muted-foreground"
            />
            <FiltersMenu filters={filters} all={all} />
            <ToolButton label={t('Mark all as read')} enabled={anyUnseen} onClick={() => markSeen(shown)}>
              <CheckCheck className="size-3.5" />
            </ToolButton>
            <ToolButton label={t('Refresh')} onClick={refreshDeskInbox}>
              {loading ? <Loading size={13} /> : <RotateCw className="size-[13px]" />}
            </ToolButton>
          </div>
          {list}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {selected && <PullRequestView key={`${selected.repo}#${selected.number}`} repo={selected.repo} number={selected.number} />}
        </div>
      </div>
    </div>
  )
}

export { InboxPage }
