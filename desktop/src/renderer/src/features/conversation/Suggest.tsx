import { File, Folder, LoaderCircle, Sparkles } from 'lucide-react'
import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { applyPick, filterCommands, relativeTo, type Trigger, triggerAt } from './lib'
import { commandsKey, loadCommands, suggestFiles, useConversation } from './store'

/** Where a composer's suggestions come from. */
export interface ComposerContext {
  /** Its attachments' key: the agent's id, `new:<workspace>`, `new`. */
  key: string
  /** The folder its `@` mentions are found in. */
  cwd?: string
  /** A live agent's commands, else a new one's by provider and folder. */
  agentId?: string
  provider?: string
}

interface Row {
  id: string
  label: string
  detail: string
  insert: string
  icon?: 'folder' | 'file' | 'skill'
  /** The label in code type (a command, a path). */
  mono: boolean
}

/** How many rows show before the list scrolls. */
const ROWS = 8

/**
 * The slash-command and `@` file list over the composer: what the caret's
 * `/command` or `@query` asks for, chosen with the arrows and Enter (or
 * Tab), or a click; Esc puts it away until the query changes.
 */
export function useSuggest({
  value,
  onChange,
  textarea,
  context,
}: {
  value: string
  onChange: (value: string) => void
  textarea: RefObject<HTMLTextAreaElement | null>
  context?: ComposerContext
}) {
  const [caret, setCaret] = useState(0)
  const [selected, setSelected] = useState(0)
  const [closedFor, setClosedFor] = useState<string | null>(null)
  const trigger = context ? triggerAt(value, Math.min(caret, value.length)) : null
  const triggerId = trigger ? `${trigger.kind}:${trigger.from}:${trigger.query}` : null
  const cmdKey = context ? commandsKey(context.agentId, context.provider, context.cwd) : ''
  const commands = useConversation((s) => s.commands[cmdKey])
  const suggestions = useConversation((s) => s.suggestions)

  // A new query: the first row again.
  useEffect(() => setSelected(0), [triggerId])

  const slash = trigger?.kind === 'slash'
  useEffect(() => {
    if (slash && context) loadCommands(context.agentId, context.provider, context.cwd)
  }, [slash, context?.agentId, context?.provider, context?.cwd])

  const mentionQuery = trigger?.kind === 'mention' ? trigger.query : null
  useEffect(() => {
    if (mentionQuery === null || !context?.cwd) return
    const cwd = context.cwd
    const timer = setTimeout(() => suggestFiles(cwd, mentionQuery), 60)
    return () => clearTimeout(timer)
  }, [mentionQuery, context?.cwd])

  const rows: Row[] | 'loading' = useMemo(() => {
    if (!trigger || !context) return []
    if (trigger.kind === 'slash') {
      if (commands === 'loading' || commands === undefined) return 'loading'
      return filterCommands(commands, trigger.query).map((c) => ({
        id: c.name,
        label: `/${c.name}`,
        detail: [c.hint, c.description].filter(Boolean).join(' · '),
        insert: c.name,
        icon: c.skill ? ('skill' as const) : undefined,
        mono: true,
      }))
    }
    if (!context.cwd || !suggestions || suggestions.cwd !== context.cwd) return []
    return suggestions.entries.map((e) => {
      const rel = relativeTo(e.path, context.cwd ?? '')
      const at = rel.lastIndexOf('/', rel.length - 2)
      return {
        id: e.path,
        label: at >= 0 ? rel.slice(at + 1) : rel,
        detail: at >= 0 ? rel.slice(0, at) : '',
        insert: e.directory && !rel.endsWith('/') ? `${rel}/` : rel,
        icon: e.directory ? ('folder' as const) : ('file' as const),
        mono: false,
      }
    })
  }, [trigger?.kind, trigger?.query, context, commands, suggestions])

  const open = !!trigger && triggerId !== closedFor && (rows === 'loading' || rows.length > 0)
  const count = rows === 'loading' ? 0 : rows.length

  const pick = (i: number) => {
    if (rows === 'loading' || !trigger) return
    const row = rows[i]
    if (!row) return
    const next = applyPick(value, trigger as Trigger, row.insert)
    onChange(next.text)
    setCaret(next.caret)
    // A folder chosen: what is in it comes next.
    if (row.icon === 'folder') setClosedFor(null)
    requestAnimationFrame(() => {
      const el = textarea.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  /** The keys the list takes while it is open; true when it took this one. */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false
    if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
      e.preventDefault()
      if (count) setSelected((s) => (s + 1) % count)
      return true
    }
    if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
      e.preventDefault()
      if (count) setSelected((s) => (s - 1 + count) % count)
      return true
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      if (!count) return false
      e.preventDefault()
      pick(selected)
      return true
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setClosedFor(triggerId)
      return true
    }
    return false
  }

  const onCaret = () => {
    const el = textarea.current
    if (el) setCaret(el.selectionStart ?? 0)
  }

  const popup = open ? (
    <SuggestList rows={rows} selected={selected} onHover={setSelected} onPick={pick} slash={!!slash} />
  ) : null

  return { popup, onKeyDown, onCaret, setCaret }
}

function SuggestList({
  rows,
  selected,
  onHover,
  onPick,
  slash,
}: {
  rows: Row[] | 'loading'
  selected: number
  onHover: (i: number) => void
  onPick: (i: number) => void
  slash: boolean
}) {
  const list = useRef<HTMLDivElement>(null)
  // The keyboard's row kept in sight.
  useLayoutEffect(() => {
    const el = list.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <div
      className="absolute inset-x-0 bottom-full z-40 mb-2 overflow-hidden rounded-xl border bg-popover p-1 shadow-lg"
      role="listbox"
      aria-label={slash ? 'Commands' : 'Files'}
      data-testid="suggest"
      // A press here must not take the caret from the message.
      onMouseDown={(e) => e.preventDefault()}
    >
      {rows === 'loading' ? (
        <div className="flex h-8 items-center gap-2 px-2 text-[12.5px] text-muted-foreground">
          <LoaderCircle className="size-3.5 animate-spin" />
          Loading commands…
        </div>
      ) : (
        <div ref={list} className="scroll-thin overflow-y-auto" style={{ maxHeight: ROWS * 32 }}>
          {rows.map((row, i) => (
            <div
              key={row.id}
              data-index={i}
              role="option"
              aria-selected={i === selected}
              onMouseMove={() => i !== selected && onHover(i)}
              onClick={() => onPick(i)}
              className={cn(
                'flex h-8 items-center gap-2 rounded-md px-2 text-[13px]',
                i === selected ? 'bg-accent text-foreground' : 'text-foreground/90',
              )}
            >
              {row.icon === 'folder' ? (
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              ) : row.icon === 'file' ? (
                <File className="size-3.5 shrink-0 text-muted-foreground" />
              ) : row.icon === 'skill' ? (
                <Sparkles className="size-3.5 shrink-0 text-primary" />
              ) : null}
              <span className={cn('shrink-0', row.mono && 'font-mono text-[12.5px]')}>{row.label}</span>
              {row.detail && <span className="min-w-0 truncate text-[12px] text-muted-foreground">{row.detail}</span>}
            </div>
          ))}
        </div>
      )}
      <div className="flex h-6 items-center gap-3 border-t px-2 pt-1 text-[11px] text-muted-foreground/80">
        <span>↑↓ to move</span>
        <span>↵ or ⇥ to choose</span>
        <span>esc to close</span>
      </div>
    </div>
  )
}
