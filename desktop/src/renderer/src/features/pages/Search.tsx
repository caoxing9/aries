import { GitBranch, MessageSquare, Search as SearchIcon, SquareStack } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { t, tf } from '@/i18n'
import { ago, cn } from '@/lib/utils'
import { showPage } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { rank } from './match'
import { ARCHIVED_SHOWN, type Found, foundFields, openFound, useArchivedFindable, useFindable } from './searchLib'
import { Empty, Keys, Page, SearchField, useListNav } from '@/components/blocks'

export { ARCHIVED_SHOWN, type Found, foundFields, openFound, useArchivedFindable, useFindable }

export function FoundRow({
  item,
  active,
  onClick,
  onHover,
}: {
  item: Found
  active: boolean
  onClick: () => void
  onHover?: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseMove={onHover}
      className={cn(
        'group flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-[13px] outline-none',
        active ? 'bg-accent' : 'hover:bg-accent/60',
      )}
    >
      <span className="relative flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-3.5">
        {item.kind === 'workspace' ? <SquareStack /> : <MessageSquare />}
        {item.status && (
          <StatusDot
            status={item.status}
            className="absolute -right-0.5 -bottom-0.5 size-[7px] ring-2 ring-background"
          />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground">{item.title}</span>
        <span className="flex min-w-0 items-center gap-1 text-[11.5px] text-muted-foreground">
          <span className="truncate">{item.where}</span>
          {item.archived && <span className="shrink-0">· {t('Archived')}</span>}
          {item.branch && item.kind === 'workspace' && (
            <>
              <GitBranch className="size-3 shrink-0 opacity-70" />
              <span className="truncate">{item.branch}</span>
            </>
          )}
        </span>
      </span>
      <span className="shrink-0 text-[11.5px] text-muted-foreground">{active ? <Keys keys="↵" /> : ago(item.at)}</span>
    </button>
  )
}

export function SearchPage() {
  const all = useFindable()
  const [query, setQuery] = useState('')
  const archivedAll = useArchivedFindable(query.trim() !== '')
  const { found, workspaces, conversations, archived } = useMemo(() => {
    const ranked = rank(all, query, foundFields).slice(0, query.trim() ? 80 : 30)
    const workspaces = ranked.filter((f) => f.kind === 'workspace')
    const conversations = ranked.filter((f) => f.kind === 'agent')
    const archived = query.trim() ? rank(archivedAll, query, foundFields).slice(0, ARCHIVED_SHOWN) : []
    return { found: [...workspaces, ...conversations, ...archived], workspaces, conversations, archived }
  }, [all, archivedAll, query])
  const pick = useCallback((f: Found) => openFound(f), [])
  const { active, setActive, onKeyDown, listRef } = useListNav(found, pick)

  const group = (title: string, items: Found[]) =>
    items.length > 0 && (
      <div className="mb-4">
        <div className="px-3 pb-1 text-[11.5px] font-medium text-muted-foreground">{title}</div>
        {items.map((item) => {
          const index = found.indexOf(item)
          return (
            <div key={`${item.kind}:${item.id}`} data-index={index}>
              <FoundRow
                item={item}
                active={index === active}
                onClick={() => pick(item)}
                onHover={() => setActive(index)}
              />
            </div>
          )
        })}
      </div>
    )

  return (
    <Page title={t('Search')}>
      <SearchField
        large
        autoFocus
        value={query}
        onChange={(q) => {
          setQuery(q)
          setActive(0)
        }}
        onKeyDown={onKeyDown}
        placeholder={t('Search workspaces and conversations by title, project or branch')}
        className="mb-5"
      />
      <div ref={listRef} role="listbox" aria-label={t('Results')}>
        {all.length === 0 ? (
          <Empty icon={<SearchIcon />} title={t('Nothing to search yet')}>
            {t('Workspaces and their conversations show here once you start one.')}
          </Empty>
        ) : found.length === 0 ? (
          <Empty icon={<SearchIcon />} title={tf('No results for “{}”', query.trim())}>
            {t('Archived conversations are in')}{' '}
            <button
              type="button"
              className="text-foreground underline underline-offset-2"
              onClick={() => showPage('history')}
            >
              {t('Archive')}
            </button>
          </Empty>
        ) : (
          <>
            {group(t('Workspaces'), workspaces)}
            {group(t('Conversations'), conversations)}
            {group(t('Archived'), archived)}
          </>
        )}
      </div>
    </Page>
  )
}
