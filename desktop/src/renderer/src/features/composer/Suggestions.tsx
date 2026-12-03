// The slash-command and `@` list over the composer: a `/command` the text starts with lists the agent's
// commands (those Aries does itself say where they open); an `@query`
// lists other conversations first (named as the sidebar names them, with
// their project and when they last moved), then the folder's files. Eight
// rows show, the rest scroll; the arrows move, Return or Tab chooses,
// Escape puts it away until the query changes.

import type { EditorState } from '@codemirror/state'
import { Bot, FileText, Folder } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '@/i18n'
import { ago, cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { filterCommands, relativeTo, type SlashCommand, uniqueBy } from '@aries/core/conversation'
import { providerFamily } from '@aries/core/model'
import { commandsKey, loadCommands, suggestFiles, useConversation } from '../conversation/store'
import { beforeCaret, CONVERSATION, insertMentionSpec, triggerOf } from './doc'
import { hidden, hint, ORCHESTRATION_SLASH_COMMANDS } from '@aries/core/slash'

export interface SuggestContext {
  key: string
  /** The folder `@` files are found in. */
  cwd?: string
  /** A live agent's commands, else a new one's by provider and folder. */
  agentId?: string
  provider?: string
}

interface Row {
  id: string
  icon?: 'bot' | 'folder' | 'file'
  label: string
  argHint?: string
  detail: string
  /** The label in code type (a command, a path). */
  code: boolean
  pick: { kind: 'slash'; insert: string } | { kind: 'mention'; path: string; dir: boolean }
}

const ROWS = 8
const ROW_H = 32

/**
 * The rows `/query` lists: the agent's commands filtered by what is typed
 * (those that start with it, then those that contain it) before the list
 * is cut, so every command and skill can be found however many there are.
 */
export function slashRows(
  commands: SlashCommand[],
  query: string,
  provider?: string,
  includeOrchestration = false,
): Row[] {
  const builtin: SlashCommand[] = includeOrchestration
    ? ORCHESTRATION_SLASH_COMMANDS.map((c) => ({ ...c, description: t(c.description) }))
    : []
  const merged = builtin.length ? [...builtin, ...commands] : commands
  return filterCommands(merged, query)
    .filter((c) => !hidden(c.name))
    .map((c) => {
      const h = hint(c.name, provider)
      const detail = h ? (c.description ? `${c.description} · ${t(h)}` : t(h)) : c.description
      return {
        id: c.name,
        label: `/${c.name}`,
        argHint: c.hint || undefined,
        detail,
        code: true,
        pick: { kind: 'slash' as const, insert: `/${c.name} ` },
      }
    })
    .filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i)
}

/** The suggestions for the composer's state; `menu` answers the editor's keys, `apply` an edit. */
export function useSuggestions(
  state: EditorState | null,
  ctx: SuggestContext,
  apply: (spec: (s: EditorState) => object) => void,
) {
  const caret = state ? beforeCaret(state) : null
  const trigger = caret ? triggerOf(caret.before) : null
  const triggerId = trigger ? `${trigger.kind}:${trigger.query}` : null
  const [selected, setSelected] = useState(0)
  const [closedFor, setClosedFor] = useState<string | null>(null)
  const cmdKey = commandsKey(ctx.agentId, ctx.provider, ctx.cwd)
  const commands = useConversation((s) => s.commands[cmdKey])
  const files = useConversation((s) => s.suggestions)
  const agents = useApp((s) => s.agents)
  const providers = useApp((s) => s.providers)
  const workspaces = useApp((s) => s.workspaces)

  useEffect(() => {
    setSelected(0)
    setClosedFor(null)
  }, [triggerId])

  const slash = trigger?.kind === 'slash'
  useEffect(() => {
    if (slash) loadCommands(ctx.agentId, ctx.provider, ctx.cwd)
  }, [slash, ctx.agentId, ctx.provider, ctx.cwd])

  const mentionQuery = trigger?.kind === 'mention' ? trigger.query : null
  useEffect(() => {
    if (mentionQuery === null || !ctx.cwd) return
    const cwd = ctx.cwd
    const timer = setTimeout(() => suggestFiles(cwd, mentionQuery), 60)
    return () => clearTimeout(timer)
  }, [mentionQuery, ctx.cwd])

  const rows: Row[] = useMemo(() => {
    if (!trigger) return []
    if (trigger.kind === 'slash') {
      const live = !!ctx.agentId
      if (!Array.isArray(commands) && !live) return []
      return slashRows(
        Array.isArray(commands) ? commands : [],
        trigger.query,
        ctx.provider ? providerFamily(ctx.provider, providers) : undefined,
        live,
      )
    }
    const q = trigger.query.toLowerCase()
    const found = Object.values(agents)
      .filter((a) => a.id !== ctx.agentId && !a.archived && !a.parentId)
      .filter((a) => !q || a.title.toLowerCase().includes(q))
      .sort((x, y) => (y.updatedAt > x.updatedAt ? 1 : y.updatedAt < x.updatedAt ? -1 : 0))
      .slice(0, q ? 5 : 4)
      .map((a): Row => {
        const ws = a.workspaceId ? workspaces[a.workspaceId] : undefined
        const place = ws?.projectName || a.cwd.split('/').filter(Boolean).pop() || ''
        const when = ago(a.updatedAt)
        return {
          id: a.id,
          icon: 'bot',
          label: a.title,
          detail: when ? `${place} · ${when === 'now' ? t('now') : when}` : place,
          code: false,
          pick: { kind: 'mention', path: `${CONVERSATION}${a.id}`, dir: false },
        }
      })
    const out = [...found]
    if (ctx.cwd && files && files.cwd === ctx.cwd) {
      for (const e of files.entries.slice(0, Math.max(0, 9 - out.length))) {
        const rel = relativeTo(e.path, ctx.cwd)
        out.push({
          id: e.path,
          icon: e.directory ? 'folder' : 'file',
          label: rel,
          detail: '',
          code: true,
          pick: { kind: 'mention', path: rel, dir: e.directory },
        })
      }
    }
    // One row per thing: a path listed twice is shown once.
    return uniqueBy(out, (r) => r.id)
  }, [
    trigger?.kind,
    trigger?.query,
    commands,
    files,
    agents,
    providers,
    workspaces,
    ctx.agentId,
    ctx.cwd,
    ctx.provider,
  ])

  const open = !!trigger && triggerId !== closedFor && rows.length > 0
  const count = rows.length

  const choose = (i: number) => {
    const row = rows[i]
    if (!row) return
    apply((s: EditorState) => {
      const at = beforeCaret(s)
      const tr = at ? triggerOf(at.before) : null
      if (!at || !tr) return {}
      if (row.pick.kind === 'slash') {
        // A command replaces what was typed.
        return {
          changes: { from: 0, to: at.head, insert: row.pick.insert },
          selection: { anchor: row.pick.insert.length },
        }
      }
      // A path becomes a chip in place of its query.
      const from = at.head - tr.query.length - 1
      return insertMentionSpec(from, at.head, row.pick.path, row.pick.dir)
    })
  }

  const menu = (key: 'down' | 'up' | 'pick' | 'close'): boolean => {
    if (!open || !count) return false
    if (key === 'down') setSelected((s) => (s + 1) % count)
    else if (key === 'up') setSelected((s) => (s - 1 + count) % count)
    else if (key === 'pick') choose(Math.min(selected, count - 1))
    else setClosedFor(triggerId)
    return true
  }

  const panel = open ? <Panel rows={rows} selected={selected} onHover={setSelected} onPick={choose} /> : null
  return { panel, menu }
}

function Panel({
  rows,
  selected,
  onHover,
  onPick,
}: {
  rows: Row[]
  selected: number
  onHover: (i: number) => void
  onPick: (i: number) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  // The keyboard's row kept in the window.
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <div
      className="mb-2 rounded-2xl border bg-popover p-1 shadow-sm"
      role="listbox"
      data-testid="suggest"
      // A press here must not take the caret from the message.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div ref={list} className="scroll-thin overflow-y-auto" style={{ maxHeight: ROWS * ROW_H }}>
        {rows.map((row, i) => (
          <div
            key={row.id}
            data-index={i}
            role="option"
            aria-selected={i === selected}
            onMouseMove={() => i !== selected && onHover(i)}
            onClick={() => onPick(i)}
            className={cn(
              'flex h-8 cursor-default items-center gap-2 rounded-xl px-2',
              i === selected ? 'bg-accent/70' : 'hover:bg-accent/70',
            )}
          >
            {row.icon === 'bot' ? (
              <Bot className="size-[15px] shrink-0 text-muted-foreground" />
            ) : row.icon === 'folder' ? (
              <Folder className="size-[15px] shrink-0 text-muted-foreground" />
            ) : row.icon === 'file' ? (
              <FileText className="size-[15px] shrink-0 text-muted-foreground" />
            ) : null}
            <span className={cn('text-[14px]', row.code ? 'shrink-0 font-mono' : 'min-w-0 shrink truncate')}>
              {row.label}
            </span>
            {row.argHint && (
              <span className="shrink-0 font-mono text-[12px] text-muted-foreground/75">{row.argHint}</span>
            )}
            {row.detail && (
              <span
                className={cn(
                  'truncate text-[13px] text-muted-foreground',
                  row.code ? 'min-w-0 flex-1' : 'ml-2 shrink-0',
                )}
              >
                {row.detail}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
