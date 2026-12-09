// The slash-command and `@` list over the composer (single full-width popover):
// - `/command` lists the agent's commands & orchestration shortcuts.
// - `@query` lists all ready providers first, followed by conversations and files.
//   Press Enter/Tab on a provider to immediately pick its first/default model,
//   or press → (or click the `▸` button) to drill down in place into that
//   provider's full-width model list (`↑/↓` to pick, `←` to go back).

import type { EditorState } from '@codemirror/state'
import { ArrowLeft, Bot, Check, ChevronRight, FileText, Folder } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '@/i18n'
import { ago, cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { filterCommands, relativeTo, type SlashCommand, uniqueBy } from '@aries/core/conversation'
import {
  filterMentionableProviders,
  modelMentionPath,
  modelShortLabel,
  orderedModelsOf,
  parseModelMentionPath,
} from '@aries/core/mentions'
import { type Model, providerFamily } from '@aries/core/model'
import { commandsKey, loadCommands, suggestFiles, useConversation } from '../conversation/store'
import { beforeCaret, CONVERSATION, insertMentionSpec, MODEL, replaceMentionSpec, slashSpec, triggerOf } from './doc'
import { Mark } from './marks'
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
  group?: 'model' | 'context'
  /** The heading of the part of the `/` list it is in: commands, skills, a plugin's. */
  section?: string
  /** A plugin's `name:` before its label, shown faint. */
  prefix?: string
  /** A plugin folded into one row: picking it lists its commands. */
  folder?: boolean
  icon?: 'bot' | 'folder' | 'file'
  providerMark?: string
  /** Provider's ordered models (default/matched model first) for in-place drill-down. */
  subModels?: Model[]
  label: string
  argHint?: string
  detail: string
  /** The label in code type (a command, a path). */
  code: boolean
  pick: { kind: 'slash'; insert: string } | { kind: 'mention'; path: string; dir: boolean }
}

const ROWS = 8
const ROW_H = 32

/** A plugin with more commands than this is folded into one row in the `/` list. */
const FOLD = 3

/** A plugin's name from its namespace, or from the `(Name) ` its commands' descriptions start with. */
function pluginName(space: string, commands: SlashCommand[]): string {
  for (const c of commands) {
    const m = /^\(([^)]+)\)\s/.exec(c.description)
    if (m) return m[1]
  }
  return space.charAt(0).toUpperCase() + space.slice(1)
}

/**
 * The rows `/query` lists: the agent's commands filtered by what is typed
 * (those that start with it, then those that contain it) before the list
 * is cut, so every command and skill can be found however many there are.
 * In parts: Aries's own, the agent's commands, skills, then each plugin's
 * (`name:` ones), which with nothing typed are one row each to open.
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
  const seen = new Set<string>()
  const all = [...builtin, ...commands].filter((c) => !hidden(c.name) && !seen.has(c.name) && !!seen.add(c.name))
  const space = (c: SlashCommand): string | null => (c.name.includes(':') ? c.name.slice(0, c.name.indexOf(':')) : null)
  const plugins = new Map<string, SlashCommand[]>()
  for (const c of all) {
    const ns = space(c)
    if (ns) plugins.set(ns, [...(plugins.get(ns) ?? []), c])
  }
  const row = (c: SlashCommand, section: string): Row => {
    const ns = space(c)
    const h = hint(c.name, provider)
    const about = ns ? c.description.replace(/^\([^)]+\)\s*/, '') : c.description
    const detail = h ? (about ? `${about} · ${t(h)}` : t(h)) : about
    return {
      id: c.name,
      section,
      label: ns ? c.name.slice(ns.length + 1) : `/${c.name}`,
      prefix: ns ? `/${ns}:` : undefined,
      argHint: c.hint || undefined,
      detail,
      code: true,
      pick: { kind: 'slash' as const, insert: `/${c.name} ` },
    }
  }
  const builtinNames = new Set(builtin.map((c) => c.name))
  const sectionOf = (c: SlashCommand): string => {
    const ns = space(c)
    if (ns) return pluginName(ns, plugins.get(ns) ?? [])
    if (builtinNames.has(c.name)) return 'Aries'
    return c.skill ? t('Skills') : t('Commands')
  }
  const rank = (c: SlashCommand): number => (builtinNames.has(c.name) ? 0 : space(c) ? 3 : c.skill ? 2 : 1)
  if (!query) {
    // A plugin of a few is listed as they are; one of many is a row to open.
    const folded = (c: SlashCommand): boolean => (plugins.get(space(c) ?? '')?.length ?? 0) > FOLD
    const loose = all.filter((c) => !folded(c)).sort((a, b) => rank(a) - rank(b))
    const folders = [...plugins.entries()]
      .filter(([, list]) => list.length > FOLD)
      .map(([ns, list]): Row => ({
        id: `plugin:${ns}`,
        section: t('Plugins'),
        label: `/${ns}:`,
        detail: `${pluginName(ns, list)} · ${list.length}`,
        code: true,
        folder: true,
        pick: { kind: 'slash', insert: `/${ns}:` },
      }))
    return [...loose.slice(0, 50).map((c) => row(c, sectionOf(c))), ...folders]
  }
  // Grouped by part, each in the order the match puts its first one.
  const found = filterCommands(all, query, 500)
  const order = new Map<string, number>()
  for (const c of found) {
    const key = sectionOf(c)
    if (!order.has(key)) order.set(key, rank(c) * 1000 + order.size)
  }
  return found
    .map((c, i) => ({ c, i, at: order.get(sectionOf(c)) ?? 0 }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map(({ c }) => row(c, sectionOf(c)))
}

/** The suggestions for the composer's state; `menu` answers the editor's keys, `apply` an edit. */
export function useSuggestions(
  state: EditorState | null,
  ctx: SuggestContext,
  apply: (spec: (s: EditorState) => object) => void,
) {
  const caret = state ? beforeCaret(state) : null
  const trigger = caret ? triggerOf(caret.before) : null
  const triggerStart = trigger?.kind === 'slash' && !!trigger.start
  const triggerId = trigger ? `${trigger.kind}:${triggerStart ? '^' : ''}${trigger.query}` : null
  const [selected, setSelected] = useState(0)
  const [drilledProviderId, setDrilledProviderId] = useState<string | null>(null)
  const [subSelected, setSubSelected] = useState(0)
  const [closedFor, setClosedFor] = useState<string | null>(null)
  const [chipSwitch, setChipSwitch] = useState<{
    from: number
    to: number
    providerId: string
    currentModelId?: string
  } | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const cmdKey = commandsKey(ctx.agentId, ctx.provider, ctx.cwd)
  const commands = useConversation((s) => s.commands[cmdKey])
  const files = useConversation((s) => s.suggestions)
  const agents = useApp((s) => s.agents)
  const providers = useApp((s) => s.providers)
  const workspaces = useApp((s) => s.workspaces)

  useEffect(() => {
    setSelected(0)
    setDrilledProviderId(null)
    setSubSelected(0)
    setClosedFor(null)
  }, [triggerId])

  // Close an inline chip model-switcher whenever the editor text/selection changes or composer switches.
  useEffect(() => {
    setChipSwitch(null)
  }, [state, ctx.key])

  useEffect(() => {
    if (!chipSwitch) return
    const onDown = (e: MouseEvent) => {
      if (panelRef.current?.contains(e.target as Node)) return
      if ((e.target as HTMLElement | null)?.closest('.cm-chip-model-switchable')) return
      setChipSwitch(null)
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [chipSwitch])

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

  const triggerKind = trigger?.kind
  const triggerQuery = trigger?.query ?? ''

  const rows: Row[] = useMemo(() => {
    if (!triggerKind) return []
    if (triggerKind === 'slash') {
      const live = !!ctx.agentId
      if (!Array.isArray(commands) && !live) return []
      // Further in than the start, only what works there: a skill, not a command.
      const list = Array.isArray(commands) ? commands : []
      return slashRows(
        triggerStart ? list : list.filter((c) => c.skill),
        triggerQuery,
        ctx.provider ? providerFamily(ctx.provider, providers) : undefined,
        live && triggerStart,
      )
    }
    const q = triggerQuery.toLowerCase()
    const providerRows: Row[] = filterMentionableProviders(providers, ctx.provider, triggerQuery).map((mp): Row => {
      const firstModel = mp.models[0]
      return {
        id: `${MODEL}${mp.provider.id}`,
        group: 'model',
        providerMark: mp.provider.id,
        subModels: mp.models,
        label: mp.provider.label,
        detail: firstModel ? modelShortLabel(mp.provider, firstModel) : '',
        code: false,
        pick: {
          kind: 'mention',
          path: modelMentionPath(mp.provider.id, firstModel?.id),
          dir: false,
        },
      }
    })
    const found = Object.values(agents)
      .filter((a) => a.id !== ctx.agentId && !a.archived && !a.parentId)
      .filter((a) => !q || a.title.toLowerCase().includes(q))
      .sort((x, y) => (y.updatedAt > x.updatedAt ? 1 : y.updatedAt < x.updatedAt ? -1 : 0))
      .slice(0, q ? 4 : 3)
      .map((a): Row => {
        const ws = a.workspaceId ? workspaces[a.workspaceId] : undefined
        const place = ws?.projectName || a.cwd.split('/').filter(Boolean).pop() || ''
        const when = ago(a.updatedAt)
        return {
          id: a.id,
          group: 'context',
          icon: 'bot',
          label: a.title,
          detail: when ? `${place} · ${when === 'now' ? t('now') : when}` : place,
          code: false,
          pick: { kind: 'mention', path: `${CONVERSATION}${a.id}`, dir: false },
        }
      })
    const out = [...providerRows, ...found]
    if (ctx.cwd && files && files.cwd === ctx.cwd) {
      for (const e of files.entries.slice(0, Math.max(0, 10 - out.length))) {
        const rel = relativeTo(e.path, ctx.cwd)
        out.push({
          id: e.path,
          group: 'context',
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
    triggerKind,
    triggerQuery,
    triggerStart,
    commands,
    files,
    agents,
    providers,
    workspaces,
    ctx.agentId,
    ctx.cwd,
    ctx.provider,
  ])

  const chipProvider = chipSwitch ? providers.find((p) => p.id === chipSwitch.providerId) : undefined
  const chipModels = useMemo(() => (chipProvider ? orderedModelsOf(chipProvider) : []), [chipProvider])
  const chipMode = !!chipSwitch && !!chipProvider && chipModels.length > 1

  const openTrigger = !!trigger && triggerId !== closedFor && rows.length > 0
  const open = chipMode || openTrigger
  const count = rows.length
  const safeSelected = count > 0 ? Math.min(selected, count - 1) : 0
  const drilledRow = !chipMode && drilledProviderId ? rows.find((r) => r.providerMark === drilledProviderId) : undefined
  const drilledModels = chipMode ? chipModels : (drilledRow?.subModels ?? [])
  const isDrilled = chipMode || (!!drilledRow && drilledModels.length > 1)
  const safeSubSelected = drilledModels.length > 0 ? Math.min(subSelected, drilledModels.length - 1) : 0

  const editModelChip = (range: { from: number; to: number }, path: string) => {
    const parsed = parseModelMentionPath(path)
    if (!parsed) return
    const p = providers.find((x) => x.id === parsed.provider)
    const models = p ? orderedModelsOf(p) : []
    if (models.length <= 1) return
    if (chipSwitch && chipSwitch.from === range.from && chipSwitch.to === range.to) {
      setChipSwitch(null)
      return
    }
    const idx = parsed.model ? models.findIndex((m) => m.id === parsed.model) : 0
    setChipSwitch({ from: range.from, to: range.to, providerId: parsed.provider, currentModelId: parsed.model })
    setSubSelected(idx >= 0 ? idx : 0)
  }

  const insertPath = (path: string, dir: boolean) => {
    apply((s: EditorState) => {
      const at = beforeCaret(s)
      const tr = at ? triggerOf(at.before) : null
      if (!at || !tr) return {}
      const from = at.head - tr.query.length - 1
      return insertMentionSpec(from, at.head, path, dir)
    })
  }

  const choose = (i: number) => {
    const row = rows[i]
    if (!row) return
    if (row.pick.kind === 'slash') {
      const insert = row.pick.insert
      apply((s: EditorState) => {
        const at = beforeCaret(s)
        const tr = at ? triggerOf(at.before) : null
        if (!at || tr?.kind !== 'slash') return {}
        return slashSpec(at.head, tr.query, insert)
      })
      return
    }
    insertPath(row.pick.path, row.pick.dir)
  }

  const drillInto = (i: number) => {
    const row = rows[i]
    if (!row?.providerMark || (row.subModels?.length ?? 0) <= 1) return
    setSelected(i)
    setDrilledProviderId(row.providerMark)
    setSubSelected(0)
  }

  const chooseSub = (j: number) => {
    const model = drilledModels[j]
    if (!model) return
    if (chipMode && chipSwitch) {
      const { from, to, providerId } = chipSwitch
      const nextPath = modelMentionPath(providerId, model.id)
      setChipSwitch(null)
      apply((s: EditorState) => {
        if (from < 0 || to > s.doc.length) return {}
        return replaceMentionSpec(from, to, nextPath, false)
      })
      return
    }
    if (!drilledRow?.providerMark) return
    insertPath(modelMentionPath(drilledRow.providerMark, model.id), false)
  }

  const menu = (key: 'down' | 'up' | 'left' | 'right' | 'pick' | 'close'): boolean => {
    if (!open) return false
    if (chipMode) {
      if (key === 'down') {
        setSubSelected((s) => (s + 1) % drilledModels.length)
        return true
      }
      if (key === 'up') {
        setSubSelected((s) => (s - 1 + drilledModels.length) % drilledModels.length)
        return true
      }
      if (key === 'pick') {
        chooseSub(safeSubSelected)
        return true
      }
      if (key === 'close' || key === 'left') {
        setChipSwitch(null)
        return true
      }
      return false
    }
    if (!count) return false
    if (key === 'right') {
      if (!isDrilled) {
        const cur = rows[safeSelected]
        if (cur?.providerMark && (cur.subModels?.length ?? 0) > 1) {
          setDrilledProviderId(cur.providerMark)
          setSubSelected(0)
          return true
        }
      }
      return false
    }
    if (key === 'left') {
      if (isDrilled) {
        setDrilledProviderId(null)
        setSubSelected(0)
        return true
      }
      return false
    }
    if (key === 'down') {
      if (isDrilled) {
        setSubSelected((s) => (s + 1) % drilledModels.length)
      } else {
        setSelected((s) => (s + 1) % count)
      }
      return true
    }
    if (key === 'up') {
      if (isDrilled) {
        setSubSelected((s) => (s - 1 + drilledModels.length) % drilledModels.length)
      } else {
        setSelected((s) => (s - 1 + count) % count)
      }
      return true
    }
    if (key === 'pick') {
      if (isDrilled) chooseSub(safeSubSelected)
      else choose(safeSelected)
      return true
    }
    setClosedFor(triggerId)
    return true
  }

  const panel = open ? (
    <Panel
      panelRef={panelRef}
      rows={rows}
      selected={safeSelected}
      drilled={
        chipMode && chipProvider
          ? {
              providerId: chipProvider.id,
              providerLabel: chipProvider.label,
              models: drilledModels,
              selected: safeSubSelected,
              currentModelId: chipSwitch?.currentModelId,
              canGoBack: false,
            }
          : isDrilled && drilledRow?.providerMark
            ? {
                providerId: drilledRow.providerMark,
                providerLabel: drilledRow.label,
                models: drilledModels,
                selected: safeSubSelected,
                canGoBack: true,
              }
            : null
      }
      onHover={setSelected}
      onPick={choose}
      onDrill={drillInto}
      onBack={() => {
        if (chipMode) {
          setChipSwitch(null)
        } else {
          setDrilledProviderId(null)
          setSubSelected(0)
        }
      }}
      onHoverSub={setSubSelected}
      onPickSub={chooseSub}
    />
  ) : null
  return { panel, menu, editModelChip }
}

function Panel({
  panelRef,
  rows,
  selected,
  drilled,
  onHover,
  onPick,
  onDrill,
  onBack,
  onHoverSub,
  onPickSub,
}: {
  panelRef: React.RefObject<HTMLDivElement | null>
  rows: Row[]
  selected: number
  drilled: {
    providerId: string
    providerLabel: string
    models: Model[]
    selected: number
    currentModelId?: string
    canGoBack: boolean
  } | null
  onHover: (i: number) => void
  onPick: (i: number) => void
  onDrill: (i: number) => void
  onBack: () => void
  onHoverSub: (j: number) => void
  onPickSub: (j: number) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const subList = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (drilled) {
      subList.current
        ?.querySelector<HTMLElement>(`[data-sub-index="${drilled.selected}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    } else {
      list.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [selected, drilled])

  return (
    <div
      ref={panelRef}
      className="absolute right-0 bottom-full left-0 z-40 mb-2 rounded-2xl border bg-popover p-1 shadow-md"
      role="listbox"
      data-testid={drilled ? 'suggest-models' : 'suggest'}
      // A press here must not take the caret from the message.
      onMouseDown={(e) => e.preventDefault()}
    >
      {drilled ? (
        <div className="flex flex-col">
          <div className="flex items-center gap-2 border-b border-border/60 px-1.5 pt-1 pb-1.5">
            {drilled.canGoBack && (
              <>
                <button
                  type="button"
                  onClick={onBack}
                  className="flex h-6 items-center gap-1 rounded-lg px-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ArrowLeft className="size-3.5" />
                  <span>{t('Back')}</span>
                </button>
                <div className="h-3.5 w-px bg-border" />
              </>
            )}
            <Mark provider={drilled.providerId} size={16} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
              {drilled.providerLabel}
            </span>
            <span className="shrink-0 pr-1 text-[11px] text-muted-foreground/80">{t('↑↓ select · Enter confirm')}</span>
          </div>
          <div ref={subList} className="scroll-thin mt-1 overflow-y-auto" style={{ maxHeight: (ROWS - 1) * ROW_H }}>
            {drilled.models.map((m, j) => {
              const isCurrent = drilled.currentModelId === m.id
              return (
                <div
                  key={m.id}
                  data-sub-index={j}
                  role="option"
                  aria-selected={j === drilled.selected}
                  onMouseMove={() => j !== drilled.selected && onHoverSub(j)}
                  onClick={() => onPickSub(j)}
                  className={cn(
                    'flex h-8 cursor-default items-center gap-2 rounded-xl px-2.5',
                    j === drilled.selected ? 'bg-accent/80 text-foreground' : 'text-foreground/90 hover:bg-accent/60',
                  )}
                >
                  <span className="shrink-0 text-[13.5px] font-medium">{m.label}</span>
                  {m.isDefault && (
                    <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      {t('Default')}
                    </span>
                  )}
                  {(m.description || m.id !== m.label) && (
                    <span className="min-w-0 flex-1 truncate text-right text-[12px] text-muted-foreground">
                      {m.description || m.id}
                    </span>
                  )}
                  {isCurrent && <Check className="size-3.5 shrink-0 text-primary" />}
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <div ref={list} className="scroll-thin overflow-x-hidden overflow-y-auto" style={{ maxHeight: ROWS * ROW_H }}>
          {rows.map((row, i) => {
            const isSelected = i === selected
            const canDrill = !!row.providerMark && (row.subModels?.length ?? 0) > 1
            const prev = i > 0 ? rows[i - 1] : undefined
            const showDivider = !!prev?.group && !!row.group && prev.group !== row.group
            const sections = rows[0]?.section !== rows[rows.length - 1]?.section
            const showSection = sections && !!row.section && prev?.section !== row.section
            return (
              <Fragment key={row.id}>
                {showDivider && <div className="mx-2 my-1 border-t border-border/55" role="separator" />}
                {showSection && (
                  <div
                    className={cn(
                      'px-2 pb-1 text-[11.5px] font-medium text-muted-foreground/80',
                      i > 0 ? 'pt-2.5' : 'pt-1',
                    )}
                  >
                    {row.section}
                  </div>
                )}
                <div
                  data-index={i}
                  role="option"
                  aria-selected={isSelected}
                  onMouseMove={() => i !== selected && onHover(i)}
                  onClick={() => onPick(i)}
                  className={cn(
                    'flex h-8 cursor-default items-center gap-2 rounded-xl px-2',
                    isSelected ? 'bg-accent/70' : 'hover:bg-accent/70',
                  )}
                >
                  {row.providerMark ? (
                    <Mark provider={row.providerMark} size={18} />
                  ) : row.icon === 'bot' ? (
                    <Bot className="size-[15px] shrink-0 text-muted-foreground" />
                  ) : row.icon === 'folder' ? (
                    <Folder className="size-[15px] shrink-0 text-muted-foreground" />
                  ) : row.icon === 'file' ? (
                    <FileText className="size-[15px] shrink-0 text-muted-foreground" />
                  ) : null}
                  <span className={cn('text-[14px]', row.code ? 'shrink-0 font-mono' : 'min-w-0 shrink truncate')}>
                    {row.prefix && <span className="text-muted-foreground/60">{row.prefix}</span>}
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
                  {row.folder && <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground/75" />}
                  {canDrill && (
                    <button
                      type="button"
                      aria-label={t('Choose model')}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDrill(i)
                      }}
                      className={cn(
                        'ml-auto flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] transition-colors',
                        isSelected
                          ? 'text-primary hover:bg-background/80'
                          : 'text-muted-foreground/75 hover:bg-background/70 hover:text-foreground',
                      )}
                    >
                      {isSelected && <span className="text-[11px]">{t('→ Choose model')}</span>}
                      <ChevronRight className="size-3.5" />
                    </button>
                  )}
                </div>
              </Fragment>
            )
          })}
        </div>
      )}
    </div>
  )
}
