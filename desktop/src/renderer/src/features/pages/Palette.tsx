// The command palette (⌘K): every registered command, every page, and the
// workspaces and conversations to open, found by a few letters and run
// from the keyboard.

import { ArrowRight, CornerDownLeft, MessageSquare, Search, SquareStack, Zap } from 'lucide-react'
import { Dialog as D } from 'radix-ui'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { type CommandDef, useRegistry } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { showPage, useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { rank } from './match'
import { type Found, foundFields, openFound, useFindable } from './Search'
import { openPalette, usePages } from './store'
import { Keys, useListNav } from '@/components/blocks'

interface Entry {
  key: string
  label: string
  /** Under it, or beside it: where a workspace is, what a command is for. */
  detail?: string
  group: string
  icon: ReactNode
  shortcut?: string
  keywords: string[]
  status?: string
  run: () => void
}

/** The order groups show in; others after these, in the order they come. */
const GROUP_ORDER = ['Actions', 'Go to', 'Workspaces', 'Conversations']

function useEntries(open: boolean): Entry[] {
  const commands = useRegistry((s) => s.commands)
  const pages = useRegistry((s) => s.pages)
  const found = useFindable()
  // Read when the palette opens: a command's `when` is about now.
  const view = useApp((s) => s.view)
  return useMemo(() => {
    if (!open) return []
    const fromCommands: Entry[] = commands
      .filter((c: CommandDef) => !c.when || c.when())
      .map((c) => ({
        key: `cmd:${c.id}`,
        label: c.label,
        group: c.group ?? 'Actions',
        icon: c.group === 'Go to' ? <ArrowRight /> : <Zap />,
        shortcut: c.shortcut,
        keywords: c.keywords ?? [],
        run: c.run,
      }))
    // A page no command leads to, from another feature: one here.
    const covered = new Set(commands.map((c) => c.id))
    const fromPages: Entry[] = pages
      .filter((p) => !covered.has(`page.${p.id}`))
      .map((p) => ({ key: `page:${p.id}`, label: p.label, group: 'Go to', icon: <ArrowRight />, keywords: [], run: () => showPage(p.id) }))
    const fromFound: Entry[] = found.map((f: Found) => ({
      key: `${f.kind}:${f.id}`,
      label: f.title,
      detail: f.where,
      group: f.kind === 'workspace' ? 'Workspaces' : 'Conversations',
      icon: f.kind === 'workspace' ? <SquareStack /> : <MessageSquare />,
      keywords: foundFields(f).slice(1).filter((x): x is string => !!x),
      status: f.status,
      run: () => openFound(f),
    }))
    return [...fromCommands, ...fromPages, ...fromFound]
  }, [open, commands, pages, found, view])
}

function Palette() {
  const open = usePages((s) => s.paletteOpen)
  const all = useEntries(open)
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (open) setQuery('')
  }, [open])

  // Ranked, then each group together (groups in their best item's order;
  // the usual ones first while nothing is typed).
  const { flat, groups } = useMemo(() => {
    let ranked = rank(all, query, (e) => [e.label, e.detail, ...e.keywords, e.group])
    if (!query.trim()) {
      const workspaces = ranked.filter((e) => e.group === 'Workspaces').slice(0, 6)
      const conversations = ranked.filter((e) => e.group === 'Conversations').slice(0, 4)
      ranked = [...ranked.filter((e) => e.group !== 'Workspaces' && e.group !== 'Conversations'), ...workspaces, ...conversations]
    } else {
      ranked = ranked.slice(0, 60)
    }
    const order: string[] = []
    for (const e of ranked) if (!order.includes(e.group)) order.push(e.group)
    if (!query.trim()) order.sort((a, b) => (GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(b) + 1 || 99))
    const groups = order.map((g) => ({ title: g, items: ranked.filter((e) => e.group === g) }))
    return { flat: groups.flatMap((g) => g.items), groups }
  }, [all, query])

  const pick = (e: Entry) => {
    openPalette(false)
    // After the dialog has gone, so focus lands where the command puts it.
    setTimeout(e.run)
  }
  const { active, setActive, onKeyDown, listRef } = useListNav(flat, pick)

  return (
    <D.Root open={open} onOpenChange={openPalette}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/20" />
        <D.Content
          className="fixed top-[16%] left-1/2 z-50 flex max-h-[min(480px,70vh)] w-[min(620px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border bg-popover shadow-2xl outline-none"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            document.getElementById('palette-input')?.focus()
          }}
        >
          <D.Title className="sr-only">Command palette</D.Title>
          <D.Description className="sr-only">Search workspaces, conversations and actions</D.Description>
          <div className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
            <Search className="size-4 shrink-0 text-muted-foreground" />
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
              placeholder="Search workspaces, conversations and actions…"
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={flat[active] ? `palette-${active}` : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/70"
            />
            <Keys keys="esc" />
          </div>
          <div ref={listRef} id="palette-list" role="listbox" className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1.5">
            {flat.length === 0 && <div className="px-3 py-8 text-center text-[13px] text-muted-foreground">No results</div>}
            {groups.map((g) => (
              <div key={g.title} role="group" aria-label={g.title} className="pb-1">
                <div className="px-2.5 pt-2 pb-1 text-[11.5px] font-medium text-muted-foreground">{g.title}</div>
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
                      className={cn('flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px]', on && 'bg-accent')}
                    >
                      <span className="relative flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
                        {e.icon}
                        {e.status && <StatusDot status={e.status} className="absolute -right-1 -bottom-1 size-[7px] ring-2 ring-popover" />}
                      </span>
                      <span className="min-w-0 truncate">{e.label}</span>
                      {e.detail && <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{e.detail}</span>}
                      {!e.detail && <span className="flex-1" />}
                      {e.shortcut && <Keys keys={e.shortcut} />}
                      {on && !e.shortcut && <CornerDownLeft className="size-3.5 shrink-0 text-muted-foreground" />}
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
