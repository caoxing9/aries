// Pull requests, the inbox: the pull requests that involve the user, from
// this computer's `gh`, in a list with its filters, the one picked beside it
// with its summary, code and checks, its actions (merge, draft, close) and
// "Fix with agent" when its checks fail. After monocode's GitHub inbox.

import { ArrowLeft, Check, CheckCheck, GitPullRequest, ListFilter, RotateCw, Search } from 'lucide-react'
import { type ReactNode, useEffect, useMemo } from 'react'
import { Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { t } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { goBack, openAgent, showPage, useApp } from '@/store/app'
import { Chip, GithubMark, LabelChip, PullRequest, statusMark } from '../github/PullRequestView'
import {
  type Filters,
  inboxItems,
  markSeen,
  narrowed,
  NO_FILTERS,
  openPullRequest,
  refreshInbox,
  select,
  setFilters,
  setInboxQuery,
  shows,
  unseen,
  useInbox,
  useInboxUnseen,
} from '../github/store'
import { agoLong } from './dialogLib'
import { type InboxItem, STATES } from './github'

export { inboxItems, openPullRequest, PullRequest, refreshInbox, unseen, useInbox, useInboxUnseen }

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
            onChange={(e) => setInboxQuery(e.target.value)}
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

/** One pull request as a page of its own (`Screen::PullRequest`): Back, then it. */
function PullRequestPage({ params }: { params?: Record<string, string> }) {
  const repo = params?.repo ?? ''
  const number = Number(params?.number ?? 0)
  const initialTab = params?.tab === 'code' || params?.tab === 'checks' ? params.tab : undefined
  const back = () => {
    if (params?.agent) openAgent(params.agent)
    else if (params?.from === 'inbox') showPage('inbox')
    else if (useApp.getState().returnTo) goBack()
    else showPage('inbox')
  }
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-10 shrink-0" />
      <div className="mx-auto flex min-h-0 w-full max-w-[1100px] flex-1 flex-col px-6">
        <div className="flex items-center">
          <Button variant="ghost" size="icon-sm" aria-label={t('Back')} title={t('Back')} onClick={back}>
            <ArrowLeft />
          </Button>
        </div>
        {repo && number > 0 && (
          <PullRequest
            key={`${repo}#${number}`}
            repo={repo}
            number={number}
            url={params?.url}
            initialTab={initialTab}
            agentId={params?.agent}
          />
        )}
      </div>
    </div>
  )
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
