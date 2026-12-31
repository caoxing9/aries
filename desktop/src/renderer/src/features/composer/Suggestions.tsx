import { EditorSelection, type EditorState } from '@codemirror/state'
import { ArrowLeft, Bot, Check, ChevronRight, FileText, Folder } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '@/i18n'
import { ago, cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { filterCommands, relativeTo, type SlashCommand, uniqueBy } from '@aries/core/conversation'
import {
  filterMentionableProviders,
  mentionableRoles,
  mentionableConversations,
  modelMentionPath,
  modelShortLabel,
  orderedModelsOf,
  parseModelMentionPath,
} from '@aries/core/mentions'
import { type Model, type Provider, providerFamily } from '@aries/core/model'
import { describeRolePermissions, findShortcutRole } from '@aries/core/orchestration'
import { commandsKey, loadCommands, suggestFiles, useConversation } from '../conversation/store'
import {
  beforeCaret,
  CONVERSATION,
  insertMentionSpec,
  MODEL,
  replaceMentionSpec,
  slashSpec,
  type Trigger,
  triggerOf,
} from './doc'
import { onComposerSelectionChange, triggerKeyOf } from './editor'
import { Mark } from './marks'
import { recalling } from './recall'
import {
  hidden,
  hint,
  ORCHESTRATION_SLASH_COMMANDS,
  REVIEW_SLASH_COMMAND,
  supportsAriesReview,
} from '@aries/core/slash'

export interface SuggestContext {
  key: string
  cwd?: string
  agentId?: string
  provider?: string
}

interface Row {
  id: string
  group?: 'role' | 'model' | 'context'
  emoji?: string
  section?: string
  prefix?: string
  folder?: boolean
  icon?: 'bot' | 'folder' | 'file'
  providerMark?: string
  subModels?: Model[]
  label: string
  argHint?: string
  detail: string
  code: boolean
  pick: { kind: 'role' | 'slash'; insert: string } | { kind: 'mention'; path: string; dir: boolean }
}

const ROWS = 8
const ROW_H = 32

const FOLD = 3

function pluginName(space: string, commands: SlashCommand[]): string {
  for (const c of commands) {
    const m = /^\(([^)]+)\)\s/.exec(c.description)
    if (m) return m[1]
  }
  return space.charAt(0).toUpperCase() + space.slice(1)
}

export function slashRows(
  commands: SlashCommand[] | undefined,
  query: string,
  provider?: string,
  includeOrchestration = false,
  providers?: readonly Provider[],
): Row[] {
  const list = commands ?? []
  const shortcutDetail = (shortcut: 'btw' | 'review', fallback: string): string => {
    if (!providers) return t(fallback)
    const found = findShortcutRole(providers, shortcut)
    if (found.status !== 'ready') return t(fallback)
    const perm = describeRolePermissions(found.role, found.provider)
    return `@${found.role.name} · ${found.provider.label} · ${t(perm.modeLabel)}`
  }
  const builtin: SlashCommand[] = includeOrchestration
    ? [
        ...ORCHESTRATION_SLASH_COMMANDS.map((c) => ({
          ...c,
          description: c.name === 'btw' ? shortcutDetail('btw', c.description) : t(c.description),
        })),
        ...(supportsAriesReview(provider, commands)
          ? [
              {
                ...REVIEW_SLASH_COMMAND,
                description: shortcutDetail('review', REVIEW_SLASH_COMMAND.description),
              },
            ]
          : []),
      ]
    : []
  const seen = new Set<string>()
  const all = [...builtin, ...list].filter((c) => !hidden(c.name) && !seen.has(c.name) && !!seen.add(c.name))
  const space = (c: SlashCommand): string | null => (c.name.includes(':') ? c.name.slice(0, c.name.indexOf(':')) : null)
  const plugins = new Map<string, SlashCommand[]>()
  for (const c of all) {
    const ns = space(c)
    if (!ns) continue
    const bucket = plugins.get(ns)
    if (bucket) bucket.push(c)
    else plugins.set(ns, [c])
  }
  const row = (c: SlashCommand, section: string): Row => {
    const ns = space(c)
    const h = hint(c.name, provider, commands)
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

export function pickInsertSpec(state: EditorState, pick: { kind: 'role' | 'slash'; insert: string }) {
  const at = beforeCaret(state)
  const tr = at ? triggerOf(at.before) : null
  if (pick.kind === 'role') {
    if (!at || tr?.kind !== 'mention') return {}
    const from = at.head - tr.query.length - 1
    return {
      changes: { from, to: at.head, insert: pick.insert },
      selection: EditorSelection.cursor(from + pick.insert.length),
      scrollIntoView: true,
    }
  }
  if (!at || tr?.kind !== 'slash') return {}
  return slashSpec(at.head, tr.query, pick.insert)
}

type MenuKey = 'down' | 'up' | 'left' | 'right' | 'pick' | 'close'

interface ChipSwitchState {
  from: number
  to: number
  providerId: string
  currentModelId?: string
  initialIndex: number
}

const NO_AGENTS: ReturnType<typeof useApp.getState>['agents'] = {}
const NO_WORKSPACES: ReturnType<typeof useApp.getState>['workspaces'] = {}

export function useSuggestions(
  state: EditorState | null,
  ctx: SuggestContext,
  apply: (spec: (s: EditorState) => object) => void,
) {
  const caret = state && !recalling(state) ? beforeCaret(state) : null
  const trigger = caret ? triggerOf(caret.before) : null
  const triggerStart = trigger?.kind === 'slash' && !!trigger.start
  const triggerId = state ? triggerKeyOf(state) : null
  const [closedFor, setClosedFor] = useState<string | null>(null)
  const [chipSwitch, setChipSwitch] = useState<ChipSwitchState | null>(null)
  const menuRef = useRef<(key: MenuKey) => boolean>(() => false)

  useEffect(() => {
    setClosedFor(null)
  }, [triggerId])

  useEffect(() => {
    setChipSwitch(null)
  }, [state, ctx.key])

  useEffect(() => {
    if (!chipSwitch) return
    return onComposerSelectionChange(ctx.key, () => setChipSwitch(null))
  }, [chipSwitch, ctx.key])

  const editModelChip = (range: { from: number; to: number }, path: string) => {
    const parsed = parseModelMentionPath(path)
    if (!parsed) return
    const p = useApp.getState().providers.find((x) => x.id === parsed.provider)
    const models = p ? orderedModelsOf(p) : []
    if (models.length <= 1) return
    if (chipSwitch && chipSwitch.from === range.from && chipSwitch.to === range.to) {
      setChipSwitch(null)
      return
    }
    const idx = parsed.model ? models.findIndex((m) => m.id === parsed.model) : 0
    setChipSwitch({
      from: range.from,
      to: range.to,
      providerId: parsed.provider,
      currentModelId: parsed.model,
      initialIndex: idx >= 0 ? idx : 0,
    })
  }

  const active = !!chipSwitch || (!!trigger && triggerId !== closedFor)
  if (!active) menuRef.current = () => false

  const menu = (key: MenuKey): boolean => menuRef.current(key)

  const panel = active ? (
    <ActiveSuggestions
      ctx={ctx}
      trigger={trigger}
      triggerStart={triggerStart}
      triggerId={triggerId}
      chipSwitch={chipSwitch}
      setChipSwitch={setChipSwitch}
      onCloseTrigger={() => setClosedFor(triggerId)}
      apply={apply}
      menuRef={menuRef}
    />
  ) : null

  return { panel, menu, editModelChip }
}

function ActiveSuggestions({
  ctx,
  trigger,
  triggerStart,
  triggerId,
  chipSwitch,
  setChipSwitch,
  onCloseTrigger,
  apply,
  menuRef,
}: {
  ctx: SuggestContext
  trigger: Trigger | null
  triggerStart: boolean
  triggerId: string | null
  chipSwitch: ChipSwitchState | null
  setChipSwitch: (next: ChipSwitchState | null) => void
  onCloseTrigger: () => void
  apply: (spec: (s: EditorState) => object) => void
  menuRef: React.RefObject<(key: MenuKey) => boolean>
}) {
  const [selected, setSelected] = useState(0)
  const [drilledProviderId, setDrilledProviderId] = useState<string | null>(null)
  const [subSelected, setSubSelected] = useState(chipSwitch?.initialIndex ?? 0)
  const panelRef = useRef<HTMLDivElement>(null)
  const triggerKind = trigger?.kind
  const triggerQuery = trigger?.query ?? ''
  const isSlash = triggerKind === 'slash'
  const isMention = triggerKind === 'mention'
  const cmdKey = commandsKey(ctx.agentId, ctx.provider, ctx.cwd)
  const commands = useConversation((s) => (isSlash ? s.commands[cmdKey] : undefined))
  const files = useConversation((s) => (isMention ? s.suggestions : null))
  const agents = useApp((s) => (isMention ? s.agents : NO_AGENTS))
  const providers = useApp((s) => s.providers)
  const workspaces = useApp((s) => (isMention ? s.workspaces : NO_WORKSPACES))

  useEffect(() => {
    setSelected(0)
    setDrilledProviderId(null)
    setSubSelected(0)
  }, [triggerId])

  useEffect(() => {
    if (chipSwitch) setSubSelected(chipSwitch.initialIndex)
  }, [chipSwitch])

  useEffect(() => {
    if (!chipSwitch) return
    const onDown = (e: MouseEvent) => {
      if (panelRef.current?.contains(e.target as Node)) return
      if ((e.target as HTMLElement | null)?.closest('.cm-chip-model-switchable')) return
      setChipSwitch(null)
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [chipSwitch, setChipSwitch])

  useEffect(() => {
    if (isSlash) loadCommands(ctx.agentId, ctx.provider, ctx.cwd)
  }, [isSlash, ctx.agentId, ctx.provider, ctx.cwd])

  const mentionQuery = isMention ? triggerQuery : null
  useEffect(() => {
    if (mentionQuery === null || !ctx.cwd) return
    const cwd = ctx.cwd
    const timer = setTimeout(() => suggestFiles(cwd, mentionQuery), 60)
    return () => clearTimeout(timer)
  }, [mentionQuery, ctx.cwd])

  const rows: Row[] = useMemo(() => {
    if (!triggerKind) return []
    if (triggerKind === 'slash') {
      const live = !!ctx.agentId
      const loaded = Array.isArray(commands) ? commands : undefined
      if (!loaded && !live) return []
      return slashRows(
        loaded ? (triggerStart ? loaded : loaded.filter((c) => c.skill)) : undefined,
        triggerQuery,
        ctx.provider ? providerFamily(ctx.provider, providers) : undefined,
        live && triggerStart,
        providers,
      )
    }
    const roles = mentionableRoles(providers, triggerQuery).map(({ role, provider }): Row => ({
      id: 'role:' + role.id,
      group: 'role',
      emoji: role.icon,
      icon: 'bot',
      label: '@' + role.name,
      detail: role.description || provider.label,
      code: false,
      pick: { kind: 'role', insert: '@' + role.name + ' ' },
    }))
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
    const found = mentionableConversations(agents, ctx.agentId, triggerQuery).map((a): Row => {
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
    const out = [...roles, ...providerRows, ...found]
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

  const openTrigger = !!trigger && rows.length > 0
  const open = chipMode || openTrigger
  const count = rows.length
  const safeSelected = count > 0 ? Math.min(selected, count - 1) : 0
  const drilledRow = !chipMode && drilledProviderId ? rows.find((r) => r.providerMark === drilledProviderId) : undefined
  const drilledModels = chipMode ? chipModels : (drilledRow?.subModels ?? [])
  const isDrilled = chipMode || (!!drilledRow && drilledModels.length > 1)
  const safeSubSelected = drilledModels.length > 0 ? Math.min(subSelected, drilledModels.length - 1) : 0

  const insertPath = (path: string, dir: boolean) => {
    apply((s: EditorState) => {
      const at = beforeCaret(s)
      const tr = at ? triggerOf(at.before) : null
      if (!at || tr?.kind !== 'mention') return {}
      const from = at.head - tr.query.length - 1
      return insertMentionSpec(from, at.head, path, dir)
    })
  }

  const choose = (i: number) => {
    const row = rows[i]
    if (!row) return
    if ('insert' in row.pick) {
      const pick = row.pick
      apply((s: EditorState) => pickInsertSpec(s, pick))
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

  menuRef.current = (key: MenuKey): boolean => {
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
      if (key === 'right') {
        setChipSwitch(null)
        return false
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
    onCloseTrigger()
    return true
  }

  useEffect(
    () => () => {
      menuRef.current = () => false
    },
    [menuRef],
  )

  if (!open) return null
  return (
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
  )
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
                  className="flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ArrowLeft className="size-(--icon-sm)" />
                  <span>{t('Back')}</span>
                </button>
                <div className="h-3.5 w-px bg-border" />
              </>
            )}
            <Mark provider={drilled.providerId} size={16} />
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{drilled.providerLabel}</span>
            <span className="shrink-0 pr-1 text-2xs text-muted-foreground/80">{t('↑↓ select · Enter confirm')}</span>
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
                  <span className="shrink-0 text-base font-medium">{m.label}</span>
                  {m.isDefault && (
                    <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                      {t('Default')}
                    </span>
                  )}
                  {(m.description || m.id !== m.label) && (
                    <span className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground">
                      {m.description || m.id}
                    </span>
                  )}
                  {isCurrent && <Check className="size-(--icon-sm) shrink-0 text-primary" />}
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
                    className={cn('px-2 pb-1 text-xs font-medium text-muted-foreground/80', i > 0 ? 'pt-2.5' : 'pt-1')}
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
                  {row.emoji ? (
                    <span className="shrink-0 text-base" aria-hidden>
                      {row.emoji}
                    </span>
                  ) : row.providerMark ? (
                    <Mark provider={row.providerMark} size={18} />
                  ) : row.icon === 'bot' ? (
                    <Bot className="size-(--icon-md) shrink-0 text-muted-foreground" />
                  ) : row.icon === 'folder' ? (
                    <Folder className="size-(--icon-md) shrink-0 text-muted-foreground" />
                  ) : row.icon === 'file' ? (
                    <FileText className="size-(--icon-md) shrink-0 text-muted-foreground" />
                  ) : null}
                  <span className={cn('text-base', row.code ? 'shrink-0 font-mono' : 'min-w-0 shrink truncate')}>
                    {row.prefix && <span className="text-muted-foreground/60">{row.prefix}</span>}
                    {row.label}
                  </span>
                  {row.argHint && (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground/75">{row.argHint}</span>
                  )}
                  {row.detail && (
                    <span
                      className={cn(
                        'truncate text-sm text-muted-foreground',
                        row.code ? 'min-w-0 flex-1' : row.group === 'role' ? 'ml-2 min-w-0' : 'ml-2 shrink-0',
                      )}
                    >
                      {row.detail}
                    </span>
                  )}
                  {row.folder && (
                    <ChevronRight className="ml-auto size-(--icon-sm) shrink-0 text-muted-foreground/75" />
                  )}
                  {canDrill && (
                    <button
                      type="button"
                      aria-label={t('Choose model')}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDrill(i)
                      }}
                      className={cn(
                        'ml-auto flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs transition-colors',
                        isSelected
                          ? 'text-primary hover:bg-background/80'
                          : 'text-muted-foreground/75 hover:bg-background/70 hover:text-foreground',
                      )}
                    >
                      {isSelected && <span className="text-2xs">{t('→ Choose model')}</span>}
                      <ChevronRight className="size-(--icon-sm)" />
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
