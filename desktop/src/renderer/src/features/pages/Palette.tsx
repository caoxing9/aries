// The command palette (⌘K): its actions in its order and words, then Git, the
// open workspace's agents and the workspaces, found by a few letters and run
// from the keyboard. The commands other features register that have no line
// of their own are found by name too, under Actions.

import { Search } from 'lucide-react'
import { Dialog as D } from 'radix-ui'
import { useEffect, useMemo, useState } from 'react'
import { t } from '@/i18n'
import { type CommandDef, useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { openAgent, openWorkspace, showPage, useApp } from '@/store/app'
import { rank } from './match'
import { workspaceTitle } from './records'
import { openPalette, usePages } from './store'
import { useListNav } from '@/components/blocks'

type Group = 'Actions' | 'Git' | 'Agents' | 'Workspaces'

interface Entry {
  key: string
  /** English: rendered with `t`. */
  label: string
  /** A title of the user's own (a workspace's, an agent's): shown as it is. */
  own?: boolean
  group: Group
  shortcut?: string
  keywords: string[]
  run: () => void
}

/**
 * The palette's own lines, in its order: the registry's command that does
 * it (the first of `ids` registered and offered now), and the name it shows.
 */
export const PALETTE_ORDER: { ids: string[]; label: string; group: Group }[] = [
  { ids: ['workspace.new'], label: 'New conversation', group: 'Actions' },
  { ids: ['settings.open'], label: 'Settings', group: 'Actions' },
  { ids: ['page.history'], label: 'History', group: 'Actions' },
  { ids: ['page.schedules'], label: 'Automations', group: 'Actions' },
  { ids: ['page.usage'], label: 'Usage', group: 'Actions' },
  { ids: ['page.import-projects'], label: 'Import projects', group: 'Actions' },
  { ids: ['sidebar.toggle'], label: 'Toggle sidebar', group: 'Actions' },
  { ids: ['composer.dictate', 'dictation.toggle'], label: 'Dictate', group: 'Actions' },
  { ids: ['composer.copy-prompt-link', 'prompt.copy-link'], label: 'Copy prompt link', group: 'Actions' },
  { ids: ['conversation.new'], label: 'New agent', group: 'Actions' },
  { ids: ['terminal.new'], label: 'New terminal', group: 'Actions' },
  { ids: ['terminal.toggle'], label: 'Toggle terminal', group: 'Actions' },
  { ids: ['conversation.to-start', 'timeline.start'], label: 'Go to the start', group: 'Actions' },
  { ids: ['explorer.toggle'], label: 'Toggle explorer', group: 'Actions' },
  { ids: ['review.changes'], label: 'Show changes', group: 'Actions' },
  { ids: ['review.changed-files', 'changes.find'], label: 'Find a changed file', group: 'Actions' },
  { ids: ['files.toggle', 'files.show'], label: 'Show files', group: 'Actions' },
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

const ORDER: Group[] = ['Actions', 'Git', 'Agents', 'Workspaces']
/** The palette's own command: not a line of itself. */
const LEFT_OUT = new Set(['palette.open'])

const offered = (c: CommandDef | undefined): c is CommandDef => !!c && (!c.when || c.when())

function useEntries(open: boolean): { listed: Entry[]; more: Entry[] } {
  const commands = useRegistry((s) => s.commands)
  const pages = useRegistry((s) => s.pages)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const view = useApp((s) => s.view)
  return useMemo(() => {
    if (!open) return { listed: [], more: [] }
    const byId = new Map(commands.map((c) => [c.id, c]))
    const used = new Set<string>()
    const listed: Entry[] = []
    for (const line of PALETTE_ORDER) {
      for (const id of line.ids) used.add(id)
      const c = line.ids.map((id) => byId.get(id)).find(offered)
      if (!c) continue
      listed.push({
        key: `cmd:${c.id}`,
        label: line.label,
        group: line.group,
        shortcut: c.shortcut,
        keywords: [c.label, ...(c.keywords ?? [])],
        run: c.run,
      })
    }
    // The open workspace's agents, then every workspace.
    const here = view.kind === 'workspace' ? view.workspaceId : null
    if (here)
      for (const a of Object.values(agents))
        if (a.workspaceId === here && !a.archived && !a.parentId)
          listed.push({
            key: `agent:${a.id}`,
            label: a.title,
            own: true,
            group: 'Agents',
            keywords: [a.provider],
            run: () => openAgent(a.id),
          })
    for (const w of Object.values(workspaces).sort((a, b) => b.activityAt.localeCompare(a.activityAt)))
      if (!w.archiving)
        listed.push({
          key: `ws:${w.id}`,
          label: workspaceTitle(w),
          own: true,
          group: 'Workspaces',
          keywords: [w.projectName, w.branch ?? ''],
          run: () => openWorkspace(w.id),
        })
    // Found by name only: the other commands, the pages no command leads to, and other workspaces' agents.
    const more: Entry[] = commands
      .filter((c) => !used.has(c.id) && !LEFT_OUT.has(c.id) && offered(c))
      .map((c) => ({
        key: `cmd:${c.id}`,
        label: c.label,
        group: c.group === 'Git' ? 'Git' : 'Actions',
        shortcut: c.shortcut,
        keywords: c.keywords ?? [],
        run: c.run,
      }))
    const covered = new Set(commands.map((c) => c.id))
    for (const p of pages)
      if (!covered.has(`page.${p.id}`))
        more.push({ key: `page:${p.id}`, label: p.label, group: 'Actions', keywords: [], run: () => showPage(p.id) })
    for (const a of Object.values(agents))
      if (a.workspaceId !== here && a.workspaceId && workspaces[a.workspaceId] && !a.archived && !a.parentId)
        more.push({
          key: `agent:${a.id}`,
          label: a.title,
          own: true,
          group: 'Agents',
          keywords: [a.provider, workspaceTitle(workspaces[a.workspaceId])],
          run: () => openAgent(a.id),
        })
    return { listed, more }
  }, [open, commands, pages, workspaces, agents, view])
}

const shown = (e: Entry): string => (e.own ? e.label : t(e.label))

function Palette() {
  const open = usePages((s) => s.paletteOpen)
  const { listed, more } = useEntries(open)
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (open) setQuery('')
  }, [open])

  // Nothing typed: the palette's own lines. Typed: the best of everything, in the palette's groups.
  const { flat, groups } = useMemo(() => {
    const items = query.trim()
      ? rank([...listed, ...more], query, (e) => [shown(e), e.label, ...e.keywords]).slice(0, 80)
      : listed
    const groups = ORDER.map((g) => ({ title: g, items: items.filter((e) => e.group === g) })).filter(
      (g) => g.items.length,
    )
    return { flat: groups.flatMap((g) => g.items), groups }
  }, [listed, more, query])

  const pick = (e: Entry) => {
    openPalette(false)
    // After the dialog has gone, so focus lands where the command puts it.
    setTimeout(e.run)
  }
  const { active, setActive, onKeyDown, listRef } = useListNav(flat, pick)

  return (
    <D.Root open={open} onOpenChange={openPalette}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <D.Content
          aria-label={t('Command palette')}
          className="fixed top-[12%] left-1/2 z-50 flex h-[420px] w-[560px] max-w-[92vw] -translate-x-1/2 flex-col overflow-hidden rounded-[22px] border border-foreground/10 bg-popover/95 shadow-2xl backdrop-blur-xl outline-none"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            document.getElementById('palette-input')?.focus()
          }}
        >
          <D.Title className="sr-only">{t('Command palette')}</D.Title>
          <D.Description className="sr-only">{t('Search workspaces, agents and actions…')}</D.Description>
          <div className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
            <Search className="size-[17px] shrink-0 text-muted-foreground" />
            <input
              id="palette-input"
              value={query}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => {
                setQuery(e.target.value)
                setActive(0)
              }}
              onKeyDown={onKeyDown}
              placeholder={t('Search workspaces, agents and actions…')}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={flat[active] ? `palette-${active}` : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground/70"
            />
          </div>
          <div
            ref={listRef}
            id="palette-list"
            role="listbox"
            className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2"
          >
            {flat.length === 0 && <div className="p-4 text-[14px] text-muted-foreground">{t('No results')}</div>}
            {groups.map((g) => (
              <div key={g.title} role="group" aria-label={t(g.title)}>
                <div className="px-4 pt-3 pb-1 text-[12px] font-medium text-muted-foreground">{t(g.title)}</div>
                {g.items.map((e) => {
                  const index = flat.indexOf(e)
                  const on = index === active
                  return (
                    <div
                      key={e.key}
                      id={`palette-${index}`}
                      data-index={index}
                      role="option"
                      aria-selected={on}
                      onClick={() => pick(e)}
                      onMouseMove={() => setActive(index)}
                      className={cn('mx-2 flex h-9 items-center gap-2 rounded-lg px-2', on && 'bg-accent')}
                    >
                      <span className="min-w-0 flex-1 truncate text-[14px] text-foreground">{shown(e)}</span>
                      {e.shortcut && (
                        <span className="shrink-0 text-[13px] text-muted-foreground/60">{e.shortcut}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

export { Palette }
