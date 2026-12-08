// Settings › Skills › Add from the market: the skills the vendors publish
// themselves (Anthropic's, OpenAI's, Google's … each a GitHub repository the
// service fetches, `skills_market.rs`), by vendor and found by what is typed,
// with skills.sh's directory searched as well. One is looked at (its
// SKILL.md and files) before it is added, or added from its row: copied to
// `~/.agents/skills` for every agent, where it came from kept.

import { ArrowLeft, Check, ExternalLink, FileText, RefreshCw, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Badge, ErrorLine, SearchField, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { isZh, t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, failed, notify } from '@/store/app'
import { Markdown } from '../timeline/Markdown'
import type { Skill } from './SettingsSkills'

export interface MarketSkill {
  name: string
  description: string
  repo: string
  /** Its folder in the repository, when known (not for a skills.sh find). */
  dir?: string
  /** The Codex plugin it comes in, in a repository of plugins. */
  plugin?: string
  /** It works through a Codex app connector, which other agents lack. */
  connector?: boolean
  installs?: number
  official?: boolean
  there: boolean
}

interface Collection {
  id: string
  label: string
  repos: string[]
  skills: MarketSkill[]
  error?: string | null
}

interface Preview {
  name: string
  description: string
  repo: string
  dir: string
  body: string
  files: { path: string; size: number }[]
  there: boolean
}

/** Rows shown at once: more are found by typing. */
const SHOWN = 150

const keyOf = (s: MarketSkill): string => `${s.repo}#${s.name}`

/** The skills of the collections picked that what is typed finds. */
export function marketFilter(collections: Collection[], source: string, query: string): MarketSkill[] {
  const needle = query.trim().toLowerCase()
  const picked = collections.filter((c) => source === 'all' || c.id === source).flatMap((c) => c.skills)
  if (!needle) return picked
  // Its name first: the same, starting with it, holding it; then what it is for.
  const score = (s: MarketSkill): number => {
    const name = s.name.toLowerCase()
    if (name === needle) return 0
    if (name.startsWith(needle)) return 1
    if (name.includes(needle)) return 2
    if ((s.plugin ?? '').toLowerCase().includes(needle)) return 3
    return s.description.toLowerCase().includes(needle) ? 4 : 5
  }
  return picked
    .map((s, i) => ({ s, i, at: score(s) }))
    .filter((x) => x.at < 5)
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.s)
}

/** An install count, short: 24.6万 / 24.6k. */
export function installs(n: number): string {
  if (isZh() && n >= 10_000) return `${(n / 10_000).toFixed(n >= 100_000 ? 0 : 1)}万`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

/** A SKILL.md without its front matter, which the page says already. */
const bodyOf = (text: string): string => text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim()

function MarketRow({
  skill,
  vendor,
  adding,
  onOpen,
  onAdd,
}: {
  skill: MarketSkill
  /** The collection's name, when several are listed. */
  vendor?: string
  adding: boolean
  onOpen: () => void
  onAdd: () => void
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-market-skill={skill.name}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpen()
      }}
      className="group flex cursor-pointer items-center gap-3 border-b border-border/50 px-3 py-2.5 last:border-b-0 hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium">{skill.name}</span>
          {skill.official && <Badge tone="primary">{t('Official')}</Badge>}
          {skill.connector && (
            <span title={t('It works through a Codex app connector, which other agents do not have')}>
              <Badge tone="warning">{tf('{} connector', skill.plugin ?? 'Codex')}</Badge>
            </span>
          )}
          {skill.plugin && !skill.connector && (
            <span className="truncate text-[11px] text-muted-foreground">{skill.plugin}</span>
          )}
        </div>
        <p className="truncate text-[12px] leading-5 text-muted-foreground">
          {skill.description || <span className="font-mono text-[11.5px]">{skill.repo}</span>}
        </p>
      </div>
      <span className="shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">
        {skill.installs !== undefined ? tf('{} installs', installs(skill.installs)) : vendor}
      </span>
      <span className="w-[68px] shrink-0 text-right" onClick={(e) => e.stopPropagation()}>
        {skill.there ? (
          <span className="inline-flex items-center gap-1 text-[12px] text-muted-foreground">
            <Check className="size-3.5" />
            {t('Added already')}
          </span>
        ) : (
          <Button size="sm" variant="secondary" className="h-7" disabled={adding} onClick={onAdd}>
            {adding ? <Spinner className="size-3.5" /> : t('Add')}
          </Button>
        )}
      </span>
    </div>
  )
}

function SkillPreview({
  skill,
  adding,
  onBack,
  onAdd,
}: {
  skill: MarketSkill
  adding: boolean
  onBack: () => void
  onAdd: (dir?: string) => void
}) {
  const [seen, setSeen] = useState<Preview | null>(null)
  const [error, setError] = useState<string>()
  const load = (): void => {
    setError(undefined)
    client
      .request('skills/preview', { repo: skill.repo, name: skill.name, dir: skill.dir }, 120_000)
      .then((p) => setSeen(p as unknown as Preview))
      .catch((e: Error) => setError(e.message))
  }
  useEffect(load, [skill.repo, skill.name, skill.dir])
  const there = skill.there || !!seen?.there
  const page = `https://github.com/${skill.repo}${seen?.dir ? `/tree/HEAD/${seen.dir}` : ''}`
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-3 border-b py-3 pr-14 pl-6">
        <Button size="icon" variant="ghost" className="size-7 shrink-0" onClick={onBack} aria-label={t('Back')}>
          <ArrowLeft />
        </Button>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center gap-2">
            <span className="text-[14px] font-semibold">{skill.name}</span>
            {skill.official && <Badge tone="primary">{t('Official')}</Badge>}
            {skill.connector && <Badge tone="warning">{tf('{} connector', skill.plugin ?? 'Codex')}</Badge>}
          </div>
          <button
            type="button"
            onClick={() => void window.aries.openExternal(page)}
            className="flex w-fit items-center gap-1 font-mono text-[11.5px] text-muted-foreground hover:text-foreground"
          >
            {skill.repo}
            {seen?.dir ? `/${seen.dir}` : ''}
            <ExternalLink className="size-3" />
          </button>
        </div>
        {there ? (
          <Button size="sm" variant="secondary" disabled={adding || !seen} onClick={() => onAdd(seen?.dir)}>
            {adding && <Spinner className="size-3.5" />}
            {t('Replace')}
          </Button>
        ) : (
          <Button size="sm" disabled={adding || !seen} onClick={() => onAdd(seen?.dir)}>
            {adding && <Spinner className="size-3.5" />}
            {t('Add for every agent')}
          </Button>
        )}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 py-4">
        {error ? (
          <ErrorLine message={error} onRetry={load} />
        ) : !seen ? (
          <div className="flex items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Spinner className="size-4" />
            {t('Fetching it…')}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {skill.connector && (
              <p className="rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-[12.5px]">
                {tf(
                  'It works through the {} app connector of Codex: other agents can read it, but not do what it says.',
                  skill.plugin ?? 'Codex',
                )}
              </p>
            )}
            {seen.description && <p className="text-[13px] leading-relaxed">{seen.description}</p>}
            <div className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-muted-foreground">
                {tf('{} files', seen.files.length)}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {seen.files.map((f) => (
                  <span
                    key={f.path}
                    className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                  >
                    <FileText className="size-3" />
                    {f.path}
                  </span>
                ))}
              </div>
            </div>
            <div className="rounded-lg border bg-card px-4 py-3">
              <Markdown text={bodyOf(seen.body)} className="text-[13px]" />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function SkillsMarket({
  open,
  onOpenChange,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: (skills: Skill[]) => void
}) {
  const [collections, setCollections] = useState<Collection[] | null>(null)
  const [error, setError] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const [source, setSource] = useState('all')
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<MarketSkill[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string>()
  const [looking, setLooking] = useState<MarketSkill | null>(null)
  const [adding, setAdding] = useState<Set<string>>(new Set())
  const [added, setAdded] = useState<Set<string>>(new Set())
  const load = (again = false): void => {
    setError(undefined)
    if (again) setRefreshing(true)
    client
      .request('skills/catalog', { again }, 300_000)
      .then((p) => setCollections((p.sources as unknown as Collection[]) ?? []))
      .catch((e: Error) => setError(e.message))
      .finally(() => setRefreshing(false))
  }
  useEffect(() => {
    if (!open) return
    setQuery('')
    setLooking(null)
    setSource('all')
    load()
  }, [open])
  // skills.sh searched once typing pauses.
  const asked = useRef(0)
  useEffect(() => {
    const q = query.trim()
    setFound(null)
    setSearchError(undefined)
    if (!open || q.length < 2) return
    const n = ++asked.current
    const timer = setTimeout(() => {
      setSearching(true)
      client
        .request('skills/search', { query: q }, 30_000)
        .then((p) => n === asked.current && setFound((p.skills as unknown as MarketSkill[]) ?? []))
        .catch((e: Error) => n === asked.current && setSearchError(e.message))
        .finally(() => n === asked.current && setSearching(false))
    }, 350)
    return () => clearTimeout(timer)
  }, [query, open])

  const isThere = (s: MarketSkill): MarketSkill => (added.has(s.name) ? { ...s, there: true } : s)
  const listed = useMemo(() => marketFilter(collections ?? [], source, query), [collections, source, query])
  // Those of skills.sh not listed above already.
  const elsewhere = useMemo(() => {
    const ours = new Set((collections ?? []).flatMap((c) => c.skills.map(keyOf)))
    return (found ?? []).filter((s) => !ours.has(keyOf(s)))
  }, [found, collections])
  const vendorOf = useMemo(() => {
    const by = new Map<string, string>()
    for (const c of collections ?? []) for (const r of c.repos) by.set(r, c.label)
    return by
  }, [collections])

  const add = (skill: MarketSkill, dir = skill.dir): void => {
    const key = keyOf(skill)
    setAdding((all) => new Set(all).add(key))
    client
      .request('skills/add', { repo: skill.repo, name: skill.name, dir }, 180_000)
      .then((p) => {
        onDone((p.skills as unknown as Skill[]) ?? [])
        const names = (p.added as unknown as string[]) ?? [skill.name]
        setAdded((all) => new Set([...all, ...names]))
        notify(tf('Every agent has {} now', names[0] ?? skill.name))
        setLooking((l) => (l && keyOf(l) === key ? { ...l, there: true } : l))
      })
      .catch(failed(tf('Could not add {}', skill.name)))
      .finally(() =>
        setAdding((all) => {
          const next = new Set(all)
          next.delete(key)
          return next
        }),
      )
  }

  const rows = (list: MarketSkill[], vendor: boolean) =>
    list
      .slice(0, SHOWN)
      .map((s) => (
        <MarketRow
          key={keyOf(s)}
          skill={isThere(s)}
          vendor={vendor ? vendorOf.get(s.repo) : undefined}
          adding={adding.has(keyOf(s))}
          onOpen={() => setLooking(isThere(s))}
          onAdd={() => add(s)}
        />
      ))
  const total = (collections ?? []).reduce((n, c) => n + c.skills.length, 0)
  const typed = query.trim().length >= 2

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="flex h-[80vh] flex-col gap-0 p-0 sm:max-w-none"
        style={{ width: 'min(860px, calc(100vw - 48px))' }}
      >
        {looking ? (
          <>
            <DialogTitle className="sr-only">{looking.name}</DialogTitle>
            <DialogDescription className="sr-only">{looking.description}</DialogDescription>
            <SkillPreview
              skill={looking}
              adding={adding.has(keyOf(looking))}
              onBack={() => setLooking(null)}
              onAdd={(dir) => add(looking, dir)}
            />
          </>
        ) : (
          <>
            <DialogHeader className="gap-1.5 px-6 pt-5">
              <DialogTitle className="text-[15px] leading-snug">{t('Skills market')}</DialogTitle>
              <DialogDescription className="text-[13px] leading-relaxed">
                {t(
                  'Skills the vendors publish themselves, and those found on skills.sh. Added ones go to ~/.agents/skills, for every agent.',
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2.5 px-6 pt-4 pb-3">
              <div className="flex items-center gap-2">
                <SearchField
                  value={query}
                  onChange={setQuery}
                  placeholder={t('Search skills, on skills.sh too')}
                  className="flex-1"
                />
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8"
                  disabled={refreshing || !collections}
                  onClick={() => load(true)}
                  aria-label={t('Fetch them again')}
                  title={t('Fetch them again')}
                >
                  <RefreshCw className={cn(refreshing && 'animate-spin')} />
                </Button>
              </div>
              {collections && (
                <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t('Vendors')}>
                  {[
                    { id: 'all', label: t('All'), count: total },
                    ...collections.map((c) => ({ ...c, count: c.skills.length })),
                  ].map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      aria-selected={source === c.id}
                      onClick={() => setSource(c.id)}
                      className={cn(
                        'flex h-7 items-center gap-1.5 rounded-full border px-3 text-[12.5px] transition-colors',
                        source === c.id
                          ? 'border-foreground/20 bg-foreground text-background'
                          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                    >
                      {c.label}
                      <span className="text-[11px] tabular-nums opacity-60">{c.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-6 pb-5">
              {error ? (
                <ErrorLine message={error} onRetry={() => load()} />
              ) : !collections ? (
                <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
                  <Spinner className="size-4" />
                  {t('Fetching the vendors’ skills…')}
                </div>
              ) : (
                <div className="flex flex-col gap-4">
                  {collections
                    .filter((c) => c.error && (source === 'all' || source === c.id))
                    .map((c) => (
                      <p key={c.id} className="text-[12px] text-destructive">
                        {tf('Could not fetch {}: {}', c.label, c.error ?? '')}
                      </p>
                    ))}
                  {listed.length > 0 ? (
                    <div className="flex flex-col overflow-hidden rounded-xl border bg-card">
                      {rows(listed, source === 'all')}
                    </div>
                  ) : (
                    !typed && (
                      <p className="py-6 text-center text-[12.5px] text-muted-foreground">{t('No skills here')}</p>
                    )
                  )}
                  {listed.length > SHOWN && (
                    <p className="text-center text-[12px] text-muted-foreground">
                      {tf('{} more: type to find them', listed.length - SHOWN)}
                    </p>
                  )}
                  {typed && (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center gap-2 text-[11.5px] font-medium text-muted-foreground">
                        <Search className="size-3.5" />
                        {t('On skills.sh')}
                        {searching && <Spinner className="size-3" />}
                      </div>
                      {searchError ? (
                        <p className="text-[12px] text-destructive">{searchError}</p>
                      ) : found && elsewhere.length === 0 ? (
                        <p className="text-[12px] text-muted-foreground">
                          {listed.length ? t('Nothing more there') : t('Nothing found')}
                        </p>
                      ) : elsewhere.length > 0 ? (
                        <div className="flex flex-col overflow-hidden rounded-xl border bg-card">
                          {rows(elsewhere, false)}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
