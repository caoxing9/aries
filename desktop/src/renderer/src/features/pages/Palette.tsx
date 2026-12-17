// Search (⌘K), as Claude's: one box over the app that finds conversations,
// projects, automations and actions by a few letters, narrowed to one kind
// by the tabs under it (← → move between them). Nothing typed, it shows the
// recent conversations and the palette's own actions; Tab starts a new
// conversation with what was typed. The commands other features register
// that have no line of their own are found by name too, under Actions.

import { CalendarClock, CornerDownLeft, Folder, MessageSquare, Zap, X } from 'lucide-react'
import { Dialog as D } from 'radix-ui'
import { workspaceShownAgent, workspaceTitle } from '@aries/core/sidebar'
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useState } from 'react'
import { t } from '@/i18n'
import { type CommandDef, useRegistry } from '@/lib/registry'
import { cn, tildify } from '@/lib/utils'
import { newChatHere, newChatIn, setDraft, showPage, useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { rank } from './match'
import { loadSchedules, openAutomation, useScheduleList } from './Schedules'
import { ARCHIVED_SHOWN, openFound, useArchivedFindable, useFindable } from './Search'
import { openPalette, usePages } from './store'
import { Keys, useListNav } from '@/components/blocks'

type Kind = 'conversation' | 'project' | 'automation' | 'action'
type Tab = 'all' | Kind

interface Entry {
  key: string
  kind: Kind
  /** English: rendered with `t`. */
  label: string
  /** A title of the user's own (a conversation's, a project's): shown as it is. */
  own?: boolean
  /** Where it is (its project, its folder), after the name. */
  detail?: string
  status?: string
  shortcut?: string
  keywords: string[]
  run: () => void
}

/**
 * The palette's own lines, in its order: the registry's command that does
 * it (the first of `ids` registered and offered now), and the name it shows.
 */
export const PALETTE_ORDER: {
  ids: string[]
  label: string
  group: 'Actions' | 'Git'
}[] = [
  { ids: ['workspace.new'], label: 'New conversation', group: 'Actions' },
  { ids: ['settings.open'], label: 'Settings', group: 'Actions' },
  { ids: ['page.history'], label: 'History', group: 'Actions' },
  { ids: ['page.schedules'], label: 'Automations', group: 'Actions' },
  { ids: ['page.artifacts'], label: 'Artifacts', group: 'Actions' },
  { ids: ['page.todos'], label: 'Todos', group: 'Actions' },
  { ids: ['page.usage'], label: 'Usage', group: 'Actions' },
  { ids: ['page.import-projects'], label: 'Import projects', group: 'Actions' },
  { ids: ['sidebar.toggle'], label: 'Toggle sidebar', group: 'Actions' },
  {
    ids: ['composer.dictate', 'dictation.toggle'],
    label: 'Dictate',
    group: 'Actions',
  },
  {
    ids: ['composer.copy-prompt-link', 'prompt.copy-link'],
    label: 'Copy prompt link',
    group: 'Actions',
  },
  { ids: ['conversation.new'], label: 'New agent', group: 'Actions' },
  { ids: ['terminal.new'], label: 'New terminal', group: 'Actions' },
  { ids: ['terminal.toggle'], label: 'Toggle terminal', group: 'Actions' },
  {
    ids: ['conversation.to-start', 'timeline.start'],
    label: 'Go to the start',
    group: 'Actions',
  },
  { ids: ['explorer.toggle'], label: 'Toggle explorer', group: 'Actions' },
  { ids: ['review.changes'], label: 'Show changes', group: 'Actions' },
  {
    ids: ['review.changed-files', 'changes.find'],
    label: 'Find a changed file',
    group: 'Actions',
  },
  {
    ids: ['files.toggle', 'files.show'],
    label: 'Show files',
    group: 'Actions',
  },
  { ids: ['browser.open'], label: 'Open browser', group: 'Actions' },
  { ids: ['review.commit'], label: 'Commit all changes', group: 'Git' },
  { ids: ['review.push'], label: 'Push', group: 'Git' },
  { ids: ['review.pull'], label: 'Pull', group: 'Git' },
  { ids: ['review.branch'], label: 'Switch branch…', group: 'Git' },
  { ids: ['review.stash'], label: 'Stash changes', group: 'Git' },
  { ids: ['review.pop'], label: 'Pop latest stash', group: 'Git' },
  { ids: ['review.squash-pr'], label: 'Squash and merge', group: 'Git' },
  { ids: ['review.merge-pr'], label: 'Merge pull request', group: 'Git' },
  { ids: ['review.create-pr'], label: 'Create pull request', group: 'Git' },
]

const TABS: { id: Tab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'conversation', label: 'Conversations' },
  { id: 'project', label: 'Projects' },
  { id: 'automation', label: 'Automations' },
  { id: 'action', label: 'Actions' },
]
/** How many recent conversations All shows before anything is typed. */
const RECENTS = 8
/** The palette's own command: not a line of itself. */
const LEFT_OUT = new Set(['palette.open'])

const offered = (c: CommandDef | undefined): c is CommandDef => !!c && (!c.when || c.when())

/** Everything the palette finds, by kind; `actions` are its own lines, `moreActions` found by name only. */
function useEntries(open: boolean, searching: boolean) {
  const commands = useRegistry((s) => s.commands)
  const pages = useRegistry((s) => s.pages)
  const projects = useApp((s) => s.projects)
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const findable = useFindable()
  const archivedFindable = useArchivedFindable(open && searching)
  const schedules = useScheduleList()
  useEffect(() => {
    if (open) void loadSchedules()
  }, [open])
  return useMemo(() => {
    const none: Entry[] = []
    if (!open)
      return {
        conversations: none,
        archived: none,
        projects: none,
        automations: none,
        actions: none,
        moreActions: none,
      }

    // A workspace, by its newest conversation, and its other conversations.
    const shownBy = (agentId: string): boolean => {
      const w = workspaces[agents[agentId]?.workspaceId ?? '']
      return !!w && workspaceShownAgent(w, agents)?.id === agentId
    }
    const conversations: Entry[] = findable
      .filter((f) => f.kind === 'workspace' || !shownBy(f.id))
      .map((f) => {
        // A workspace by what the sidebar calls it: its newest conversation's title.
        const w = f.kind === 'workspace' ? workspaces[f.id] : undefined
        const label = w ? workspaceTitle(w, agents) : f.title
        return {
          key: `${f.kind}:${f.id}`,
          kind: 'conversation' as const,
          label,
          own: true,
          detail: f.where !== label ? f.where : undefined,
          status: f.status,
          keywords: [f.title, f.where, f.branch ?? ''],
          run: () => openFound(f),
        }
      })

    // Archived conversations: found by name only, and opening one restores it.
    const archived: Entry[] = archivedFindable.map((f) => ({
      key: `archived:${f.id}`,
      kind: 'conversation' as const,
      label: f.title,
      own: true,
      detail: `${f.where} · ${t('Archived')}`,
      keywords: [f.title, f.where, f.branch ?? ''],
      run: () => openFound(f),
    }))

    const projectList: Entry[] = Object.values(projects)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({
        key: `project:${p.id}`,
        kind: 'project',
        label: p.name,
        own: true,
        detail: tildify(p.rootPath),
        keywords: [p.rootPath],
        run: () => newChatIn(p.id),
      }))

    const automations: Entry[] = (schedules ?? []).map((s) => ({
      key: `automation:${s.id}`,
      kind: 'automation',
      label: s.name,
      own: true,
      detail: s.when || undefined,
      keywords: [s.prompt],
      run: () => openAutomation(s.id),
    }))

    const byId = new Map(commands.map((c) => [c.id, c]))
    const used = new Set<string>()
    const actions: Entry[] = []
    for (const line of PALETTE_ORDER) {
      for (const id of line.ids) used.add(id)
      const c = line.ids.map((id) => byId.get(id)).find(offered)
      if (!c) continue
      actions.push({
        key: `cmd:${c.id}`,
        kind: 'action',
        label: line.label,
        detail: line.group === 'Git' ? 'Git' : undefined,
        shortcut: c.shortcut,
        keywords: [c.label, line.group, ...(c.keywords ?? [])],
        run: c.run,
      })
    }
    const moreActions: Entry[] = commands
      .filter((c) => !used.has(c.id) && !LEFT_OUT.has(c.id) && offered(c))
      .map((c) => ({
        key: `cmd:${c.id}`,
        kind: 'action',
        label: c.label,
        detail: c.group === 'Git' ? 'Git' : undefined,
        shortcut: c.shortcut,
        keywords: [c.group ?? '', ...(c.keywords ?? [])],
        run: c.run,
      }))
    const covered = new Set(commands.map((c) => c.id))
    for (const p of pages)
      if (!covered.has(`page.${p.id}`))
        moreActions.push({
          key: `page:${p.id}`,
          kind: 'action',
          label: p.label,
          keywords: [],
          run: () => showPage(p.id),
        })
    return {
      conversations,
      archived,
      projects: projectList,
      automations,
      actions,
      moreActions,
    }
  }, [open, commands, pages, projects, agents, workspaces, findable, archivedFindable, schedules])
}

const shown = (e: Entry): string => (e.own ? e.label : t(e.label))
const detailOf = (e: Entry): string | undefined => (e.detail && !e.own ? t(e.detail) : e.detail)

const ICONS: Record<Kind, ReactNode> = {
  conversation: <MessageSquare />,
  project: <Folder />,
  automation: <CalendarClock />,
  action: <Zap />,
}

function Palette() {
  const open = usePages((s) => s.paletteOpen)
  const [query, setQuery] = useState('')
  const { conversations, archived, projects, automations, actions, moreActions } = useEntries(open, query.trim() !== '')
  const [tab, setTab] = useState<Tab>('all')
  useEffect(() => {
    if (open) {
      setQuery('')
      setTab('all')
    }
  }, [open])

  // Nothing typed: under All the recent conversations and the actions, under a kind all of it.
  // Typed: the best of the kind (of everything, under All) first.
  const { flat, groups } = useMemo(() => {
    const pool: Record<Tab, Entry[]> = {
      all: [...conversations, ...projects, ...automations, ...actions, ...moreActions],
      conversation: conversations,
      project: projects,
      automation: automations,
      action: [...actions, ...moreActions],
    }
    let groups: { title?: string; items: Entry[] }[]
    if (query.trim()) {
      const find = (list: Entry[]) => rank(list, query, (e) => [shown(e), e.label, detailOf(e), ...e.keywords])
      groups = [{ items: find(pool[tab]).slice(0, 80) }]
      // Archived conversations after the rest, under their own heading.
      if (tab === 'all' || tab === 'conversation')
        groups.push({ title: 'Archived', items: find(archived).slice(0, ARCHIVED_SHOWN) })
    } else if (tab === 'all')
      groups = [
        { title: 'Recents', items: conversations.slice(0, RECENTS) },
        { title: 'Actions', items: actions },
      ]
    else if (tab === 'conversation') groups = [{ items: conversations.slice(0, 100) }]
    else if (tab === 'action') groups = [{ items: actions }]
    else groups = [{ items: pool[tab] }]
    groups = groups.filter((g) => g.items.length)
    return { flat: groups.flatMap((g) => g.items), groups }
  }, [conversations, archived, projects, automations, actions, moreActions, query, tab])

  const pick = (e: Entry) => {
    openPalette(false)
    // After the dialog has gone, so focus lands where the command puts it.
    setTimeout(e.run)
  }
  const { active, setActive, onKeyDown, listRef } = useListNav(flat, pick)

  const moveTab = (by: number) => {
    const at = TABS.findIndex((x) => x.id === tab)
    setTab(TABS[(at + by + TABS.length) % TABS.length].id)
    setActive(0)
  }
  /** Tab: a new conversation, what was typed in its box. */
  const compose = () => {
    const text = query.trim()
    openPalette(false)
    setTimeout(() => {
      newChatHere()
      if (text) setDraft('new', text)
    })
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
    if (plain && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      // Between the tabs when the caret has nowhere further to go that way.
      const input = e.currentTarget
      const atEdge =
        input.selectionStart === input.selectionEnd &&
        (e.key === 'ArrowLeft' ? input.selectionStart === 0 : input.selectionStart === input.value.length)
      if (atEdge) {
        e.preventDefault()
        moveTab(e.key === 'ArrowLeft' ? -1 : 1)
        return
      }
    }
    if (plain && e.key === 'Tab') {
      e.preventDefault()
      compose()
      return
    }
    onKeyDown(e)
  }

  return (
    <D.Root open={open} onOpenChange={openPalette}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <D.Content
          aria-label={t('Command palette')}
          className="fixed top-[12%] left-1/2 z-50 flex h-[min(560px,76vh)] w-[680px] max-w-[92vw] -translate-x-1/2 flex-col overflow-hidden rounded-[22px] border border-foreground/10 bg-popover shadow-2xl outline-none"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            document.getElementById('palette-input')?.focus()
          }}
        >
          <D.Title className="sr-only">{t('Command palette')}</D.Title>
          <D.Description className="sr-only">{t('Search workspaces, agents and actions…')}</D.Description>
          <div className="shrink-0 border-b px-3 pt-2 pb-2.5">
            <div className="flex h-11 items-center gap-2 pl-2">
              <input
                id="palette-input"
                value={query}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActive(0)
                }}
                onKeyDown={onKey}
                placeholder={t('Search workspaces, agents and actions…')}
                role="combobox"
                aria-expanded="true"
                aria-controls="palette-list"
                aria-activedescendant={flat[active] ? `palette-${active}` : undefined}
                className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground/70"
              />
              <D.Close
                aria-label={t('Close')}
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-[17px]"
              >
                <X />
              </D.Close>
            </div>
            <div role="tablist" aria-label={t('Search')} className="flex gap-1 pt-1">
              {TABS.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  role="tab"
                  tabIndex={-1}
                  aria-selected={tab === x.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setTab(x.id)
                    setActive(0)
                  }}
                  className={cn(
                    'h-7 rounded-lg px-2.5 text-[13px] transition-colors',
                    tab === x.id
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                  )}
                >
                  {t(x.label)}
                </button>
              ))}
            </div>
          </div>
          <div
            ref={listRef}
            id="palette-list"
            role="listbox"
            className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2"
          >
            {flat.length === 0 && <div className="px-3 py-4 text-[14px] text-muted-foreground">{t('No results')}</div>}
            {groups.map((g, gi) => (
              <div key={g.title ?? gi} role="group" aria-label={g.title ? t(g.title) : undefined}>
                <div
                  className={cn('px-2 pb-1 text-[12px] font-medium text-muted-foreground', g.title ? 'pt-3' : 'pt-2')}
                >
                  {g.title ? t(g.title) : null}
                </div>
                {g.items.map((e) => {
                  const index = flat.indexOf(e)
                  const on = index === active
                  const detail = detailOf(e)
                  return (
                    <div
                      key={e.key}
                      id={`palette-${index}`}
                      data-index={index}
                      role="option"
                      aria-selected={on}
                      onClick={() => pick(e)}
                      onMouseMove={() => setActive(index)}
                      className={cn('flex h-10 cursor-default items-center gap-2.5 rounded-lg px-2', on && 'bg-accent')}
                    >
                      <span className="relative flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
                        {ICONS[e.kind]}
                        {e.status && (
                          <StatusDot
                            status={e.status}
                            className="absolute -right-0.5 -bottom-0.5 size-[7px] ring-2 ring-popover"
                          />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[14px] text-foreground">
                        {shown(e)}
                        {detail && <span className="text-muted-foreground"> · {detail}</span>}
                      </span>
                      {on ? (
                        <CornerDownLeft className="size-4 shrink-0 text-muted-foreground" />
                      ) : (
                        e.shortcut && (
                          <span className="shrink-0 text-[13px] text-muted-foreground/60">{e.shortcut}</span>
                        )
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
          <div className="flex h-11 shrink-0 items-center gap-5 border-t px-4 text-[12px] text-muted-foreground">
            <Hint label={t('Close')} keys={['Esc']} />
            <Hint label={t('Change type')} keys={['←', '→']} />
            <Hint label={t('Open')} keys={['↵']} />
            <span className="flex-1" />
            <Hint label={t('New conversation')} keys={['Tab']} />
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

function Hint({ label, keys }: { label: string; keys: string[] }) {
  return (
    <span className="flex items-center gap-1.5">
      {label}
      <span className="flex gap-0.5">
        {keys.map((k) => (
          <Keys key={k} keys={k} />
        ))}
      </span>
    </span>
  )
}

export { Palette }
