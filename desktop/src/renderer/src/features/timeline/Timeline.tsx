import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock,
  Copy,
  File,
  ImageIcon,
  Layers,
  LoaderCircle,
  RotateCw,
  XCircle,
} from 'lucide-react'
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isZh, t, tf } from '@/i18n'
import { type Agent, isRunning, supervisedWorkersOf, workerExecutionReason } from '@aries/core/model'
import {
  type Compaction,
  type Item,
  type OrchestrationDeliveryWorker,
  parseOrchestrationDelivery,
} from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import {
  cancelContinue,
  loadOlder,
  notify,
  openAgent,
  retryRecovery,
  stopAgent,
  type Timeline as TimelineState,
  useApp,
} from '@/store/app'
import { useSettings } from '@/store/settings'
import { ImageViewer, PictureHover } from '../conversation/Attachments'
import { type SettledBatchEntry, SettledSubagentBatchCard } from '../conversation/dock'
import { ReplyActions, TimelineActionsContext, UserActions } from '../conversation/MessageActions'
import { deliver, sentOf, useConversation } from '../conversation/store'
import {
  ArtifactCards,
  ChangesCard,
  GroupLine,
  MadeCards,
  ThinkingLine,
  TodoCard,
  TurnMetaButton,
  TurnMetaRow,
  WorkLine,
} from './Cards'
import {
  clearLiveTurnStart,
  foldAs,
  formatTurnMeta,
  isBottomTurnDuration,
  isTrivialTurn,
  type Row,
  rowKey,
  sameSlice,
  sameTurnMeta,
  summarizeOrchRun,
  turnArtifacts,
  type TurnDurationPlacement,
  turnMade,
  type TurnMeta,
} from '@aries/core/fold'
import { splitPullRequestLinks } from '@aries/core/github'
import {
  cleanModelId,
  type DirectModelTarget,
  formatModelDisplay,
  modelDisplayParts,
  splitModelMentions,
} from '@aries/core/mentions'
import { LiveRow } from './Live'
import { Markdown, PullRequestChip } from './Markdown'
import { NoteLayer, SentNotes } from './Notes'
import { SentQuotes } from './Quotes'
import { findPictures, picturesKey, setFold, toggleThought, useTimelineUi } from './store'
import {
  chatTime,
  compactionLabels,
  CONTEXT_MARK,
  gist,
  referredNames,
  splitConversationMentions,
  quotePieces,
  retryWords,
  sentAt,
  splitNotes,
  splitQuotes,
} from '@aries/core/text'
import { ToolGlyph, ToolRow } from './ToolRow'
import './timeline.css'
import { WorkingMark } from '@/features/shell/Mark'
import {
  indexUnifiedChildren,
  nativeOrigin,
  templateIncludesRole,
  workerOrigin,
  workerRoleKey,
} from '@aries/core/subagents'
import { Mark } from '../composer/marks'
import { ChildDisplayTitle, ChildOriginBadge, ChildOriginMark } from '../orchestration/ChildOrigin'
import { openSubagentView, openWorkerView } from '../orchestration/store'

export function segments(text: string): ({ text: string } | { chip: string })[] {
  const out: ({ text: string } | { chip: string })[] = []
  const re = /\[([^[\]\n]{1,160})\]/g
  let at = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name) || name.trim() !== name) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ chip: name })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

export const isImageName = (name: string): boolean => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff|avif)$/i.test(name)

const chipName = (name: string): string => {
  const chars = Array.from(name)
  return chars.length <= 24 ? name : `${chars.slice(0, 14).join('')}…${chars.slice(-9).join('')}`
}

function SentChip({ name, thumb, big, onOpen }: { name: string; thumb?: string; big?: string; onOpen: () => void }) {
  return (
    <PictureHover url={big ?? thumb} name={chipName(name)}>
      <span className="mr-[5px] ml-px inline-block align-middle">
        <span
          role={thumb ? 'button' : undefined}
          onClick={thumb ? onOpen : undefined}
          title={thumb ? undefined : name}
          className={cn(
            'inline-flex h-[22px] -translate-y-px items-center gap-[5px] rounded-md border border-primary/35 bg-background pr-[7px] pl-1 align-middle',
            thumb && 'hover:border-primary',
          )}
        >
          {thumb ? (
            <img src={thumb} alt="" className="size-4 rounded-[3px] object-cover" />
          ) : isImageName(name) ? (
            <ImageIcon className="size-[13px] text-muted-foreground" />
          ) : (
            <File className="size-[13px] text-muted-foreground" />
          )}
          <span className="truncate text-[12px] text-foreground">{chipName(name)}</span>
        </span>
      </span>
    </PictureHover>
  )
}

const titleToAgentIdCache = new WeakMap<Record<string, Agent>, Map<string, string>>()

export function resolveAgentIdByTitle(agents: Record<string, Agent>, name: string): string | undefined {
  let map = titleToAgentIdCache.get(agents)
  if (!map) {
    map = new Map()
    const bestAt = new Map<string, string>()
    for (const a of Object.values(agents)) {
      const prev = bestAt.get(a.title)
      if (prev === undefined || a.updatedAt > prev) {
        bestAt.set(a.title, a.updatedAt)
        map.set(a.title, a.id)
      }
    }
    titleToAgentIdCache.set(agents, map)
  }
  return map.get(name)
}

const SentConversationChip = memo(function SentConversationChip({ name }: { name: string }) {
  const agentId = useApp((s) => resolveAgentIdByTitle(s.agents, name))
  return (
    <span
      role={agentId ? 'button' : undefined}
      title={name}
      data-testid="conversation-chip"
      onClick={agentId ? () => openAgent(agentId) : undefined}
      className={cn(
        'mx-0.5 inline-flex h-5 max-w-[320px] items-center gap-[5px] rounded-md border border-current/20 bg-current/[0.08] px-1.5 align-baseline transition-colors',
        agentId && 'cursor-pointer hover:bg-current/[0.15]',
      )}
    >
      <Bot className="size-3 shrink-0 opacity-75" />
      <span className="self-baseline truncate text-[13px] leading-[18px] font-medium">{name}</span>
    </span>
  )
})

function SentFrom({ from }: { from: { agentId: string; title: string } }) {
  const here = useApp((s) => !!s.agents[from.agentId])
  return (
    <button
      type="button"
      data-testid="sent-from"
      disabled={!here}
      onClick={() => openAgent(from.agentId)}
      className="inline-flex max-w-full items-center gap-1 text-[12px] text-(--fg-faint) enabled:cursor-pointer enabled:hover:text-(--fg)"
    >
      <Bot className="size-3 shrink-0" />
      <span className="truncate">{tf('From 《{}》', from.title || t('another conversation'))}</span>
    </button>
  )
}

function SentModelChip({ mention }: { mention: DirectModelTarget }) {
  const providers = useApp((s) => s.providers)
  const parts = modelDisplayParts(mention.provider, mention.model, providers)
  return (
    <span
      title={parts.full}
      data-testid="sent-model-chip"
      className="mx-0.5 inline-flex h-[21px] -translate-y-px items-center gap-[5px] rounded-full border border-current/15 bg-current/[0.07] pr-2 pl-1.5 align-middle text-[12.5px] leading-none text-inherit"
    >
      <Mark provider={parts.providerId} size={14} />
      <span className="font-medium tracking-[-0.005em]">{parts.primary}</span>
      {parts.secondary && (
        <>
          <span className="opacity-45">·</span>
          <span className="opacity-75">{parts.secondary}</span>
        </>
      )}
    </span>
  )
}

function MessageTime({ at }: { at?: string }) {
  const time = sentAt(at)
  return time ? (
    <span className="msg-time pt-0.5 text-[11px] text-(--fg-faint) tabular-nums select-none">{time}</span>
  ) : null
}

function resolveDeliveredWorker(
  entry: OrchestrationDeliveryWorker,
  children: Agent[],
  directAgent: Agent | undefined,
): Agent | undefined {
  if (directAgent && !directAgent.archived) return directAgent
  const norm = (s?: string) => (s ?? '').trim().toLowerCase()
  const targetLabel = norm(entry.label)
  const targetProv = norm(entry.provider)
  const exact = children.find(
    (c) => norm(c.lineage?.label || c.title) === targetLabel && (!targetProv || norm(c.provider) === targetProv),
  )
  if (exact) return exact
  return children.find(
    (c) =>
      targetLabel.length >= 4 &&
      norm(c.lineage?.label || c.title).startsWith(targetLabel) &&
      (!targetProv || norm(c.provider) === targetProv),
  )
}

function deliveryStatusMeta(status: string): {
  label: string
  tone: string
  icon: 'ok' | 'interrupted' | 'failed' | 'canceled'
} {
  switch (status) {
    case 'interrupted':
      return { label: t('Interrupted'), tone: 'bg-(--warn)/12 text-(--warn)', icon: 'interrupted' }
    case 'failed':
      return { label: t('Failed'), tone: 'bg-(--danger)/12 text-(--danger)', icon: 'failed' }
    case 'canceled':
      return { label: t('Stopped'), tone: 'bg-muted text-muted-foreground', icon: 'canceled' }
    default:
      return { label: t('Completed'), tone: 'bg-(--dot-success)/12 text-(--dot-success)', icon: 'ok' }
  }
}

const OrchestrationDeliveryRow = memo(function OrchestrationDeliveryRow({
  agentId,
  item,
}: {
  agentId: string
  item: Extract<Item, { kind: 'user' }>
}) {
  const workers = useMemo(() => parseOrchestrationDelivery(item), [item])
  const parentProvider = useApp((s) => s.agents[agentId]?.provider)
  const children = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agentId)))
  const directAgents = useApp(useShallow((s) => workers.map((w) => (w.workerId ? s.agents[w.workerId] : undefined))))
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const subs = useConversation((s) => s.subagents[agentId])
  const seqMap = useMemo(() => indexUnifiedChildren(children, subs ?? []), [children, subs])
  if (!workers.length) return null

  return (
    <div className="my-0.5 flex flex-col" data-testid="orchestration-delivery">
      {workers.map((w, idx) => {
        const liveAgent = resolveDeliveredWorker(w, children, directAgents[idx])
        const targetId = liveAgent?.id
        const effectiveStatus = w.status || w.workerState?.phase || 'completed'
        const meta = deliveryStatusMeta(effectiveStatus)
        const modelText = w.model ? cleanModelId(w.model) : liveAgent?.model ? cleanModelId(liveAgent.model) : undefined
        const provDisplay =
          w.provider && w.provider !== parentProvider ? formatModelDisplay(w.provider, modelText, providers) : undefined
        const origin = workerOrigin(
          {
            provider: w.provider || liveAgent?.provider || '',
            lineage: liveAgent?.lineage ?? (w.role ? { role: w.role } : undefined),
          },
          parentProvider,
        )
        const roleKey = workerRoleKey(liveAgent?.lineage?.role ?? w.role)
        const seq = targetId ? seqMap.get(`worker:${targetId}`) : undefined
        const provId = w.provider || liveAgent?.provider || ''
        const provName = providers.find((p) => p.id === provId)?.label ?? provId
        const nameCtx = {
          ...(seq !== undefined ? { seq } : {}),
          roleKey,
          rawTitle: w.label,
          providerLabel: provName,
          modelLabel: modelText,
        }
        const badge =
          origin.badge && !(templateIncludesRole(nameFormat) && origin.badge === roleKey) ? origin.badge : undefined
        const diff = liveAgent?.lineage?.diffStat ?? w.diffStat
        const hasDiff = !!diff && (diff.additions > 0 || diff.deletions > 0)
        const errorText =
          w.error ||
          liveAgent?.workerState?.interruption?.message ||
          w.workerState?.interruption?.message ||
          (liveAgent ? workerExecutionReason(liveAgent) : undefined)
        const inner = (
          <>
            <span className="flex size-4 shrink-0 items-center justify-center">
              {meta.icon === 'interrupted' ? (
                <AlertTriangle className="size-3.5 text-(--warn)" />
              ) : meta.icon === 'failed' ? (
                <XCircle className="size-3.5 text-(--danger)" />
              ) : (
                <Check className="size-3.5 text-muted-foreground/70" />
              )}
            </span>
            <ChildOriginMark
              origin={origin}
              provider={w.provider || liveAgent?.provider}
              size={13}
              className="opacity-85 group-hover/del:opacity-100"
            />
            <ChildDisplayTitle ctx={nameCtx} className="text-[12.5px] font-medium text-foreground/80" />
            <ChildOriginBadge badge={badge} />
            {provDisplay && (
              <span className="hidden min-w-0 shrink truncate text-[12px] text-(--fg-faint) sm:inline">
                {provDisplay}
              </span>
            )}
            {errorText && (effectiveStatus === 'interrupted' || effectiveStatus === 'failed') && (
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[12px]',
                  effectiveStatus === 'failed' ? 'text-(--danger)/85' : 'text-(--warn)',
                )}
                title={errorText}
              >
                {errorText}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11.5px] text-(--fg-faint)">
              {hasDiff && diff && (
                <span className="font-mono text-[11px] tabular-nums">
                  <span className="text-(--ok)">+{diff.additions}</span>
                  {diff.deletions > 0 && <span className="ml-1 text-(--danger)">−{diff.deletions}</span>}
                </span>
              )}
              {effectiveStatus === 'interrupted' && <span className="text-(--warn)">{meta.label}</span>}
              {effectiveStatus === 'failed' && <span className="text-(--danger)">{meta.label}</span>}
              {effectiveStatus === 'canceled' && <span>{meta.label}</span>}
              {targetId && (
                <ChevronRight className="size-3.5 opacity-60 transition-opacity group-hover/del:opacity-100" />
              )}
            </span>
          </>
        )
        const baseCls =
          'group/del -mx-2 flex h-[30px] w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 text-left transition-colors'
        return targetId ? (
          <button
            key={`${w.workerId || w.label}-${idx}`}
            type="button"
            onClick={() => openWorkerView(agentId, targetId)}
            className={cn(baseCls, 'hover:bg-(--hl)')}
          >
            {inner}
          </button>
        ) : (
          <div key={`${w.workerId || w.label}-${idx}`} className={baseCls}>
            {inner}
          </div>
        )
      })}
    </div>
  )
})

function SettledOrchestrationBatchRow({
  agentId,
  items,
  row,
}: {
  agentId: string
  items: Item[]
  row: Extract<Row, { kind: 'orch' }>
}) {
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const summary = useMemo(() => summarizeOrchRun(items, row.start, row.end), [items, row.start, row.end])
  const parentProvider = useApp((s) => s.agents[agentId]?.provider)
  const children = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agentId)))
  const directAgents = useApp(
    useShallow((s) => summary.workers.map((w) => (w.workerId ? s.agents[w.workerId] : undefined))),
  )
  const providers = useApp((s) => s.providers)
  const subs = useConversation((s) => s.subagents[agentId])
  const seqMap = useMemo(() => indexUnifiedChildren(children, subs ?? []), [children, subs])
  if (!showCompleted) return null

  const entries: SettledBatchEntry[] = summary.workers.map((w, idx) => {
    const liveAgent = resolveDeliveredWorker(w, children, directAgents[idx])
    const targetId = liveAgent?.id
    const rawStatus = w.status || w.workerState?.phase || 'completed'
    const status: SettledBatchEntry['status'] =
      rawStatus === 'failed' || rawStatus === 'interrupted' || rawStatus === 'canceled' ? rawStatus : 'completed'
    const modelText = w.model ? cleanModelId(w.model) : liveAgent?.model ? cleanModelId(liveAgent.model) : undefined
    const origin = workerOrigin(
      {
        provider: w.provider || liveAgent?.provider || '',
        lineage: liveAgent?.lineage ?? (w.role ? { role: w.role } : undefined),
      },
      parentProvider,
    )
    const roleKey = workerRoleKey(liveAgent?.lineage?.role ?? w.role)
    const seq = targetId ? seqMap.get(`worker:${targetId}`) : undefined
    const provId = w.provider || liveAgent?.provider || ''
    const provName = providers.find((p) => p.id === provId)?.label ?? provId
    const nameCtx = {
      ...(seq !== undefined ? { seq } : {}),
      roleKey,
      rawTitle: w.label,
      providerLabel: provName,
      modelLabel: modelText,
    }
    const diff = liveAgent?.lineage?.diffStat ?? w.diffStat
    const errorText =
      status === 'interrupted' || status === 'failed'
        ? w.error ||
          liveAgent?.workerState?.interruption?.message ||
          w.workerState?.interruption?.message ||
          (liveAgent ? workerExecutionReason(liveAgent) : undefined)
        : undefined
    return {
      key: `${w.workerId || w.label}-${idx}`,
      status,
      title: w.label || provName || t('Sub-agent'),
      titleNode: <ChildDisplayTitle ctx={nameCtx} />,
      originNode: <ChildOriginMark origin={origin} provider={provId} size={13} />,
      avatarNode: <ChildOriginMark origin={origin} provider={provId} size={11.5} />,
      detail: errorText,
      additions: diff?.additions,
      deletions: diff?.deletions,
      onOpen: targetId ? () => openWorkerView(agentId, targetId) : undefined,
    }
  })

  return (
    <SettledSubagentBatchCard
      agentId={agentId}
      foldId={row.id}
      open={row.open}
      entries={entries}
      testId="orchestration-run-row"
    />
  )
}

function NativeSubagentBatchRow({
  agentId,
  items,
  row,
}: {
  agentId: string
  items: Item[]
  row: Extract<Row, { kind: 'subagents' }>
}) {
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const parentProvider = useApp((s) => s.agents[agentId]?.provider)
  const children = useApp(useShallow((s) => supervisedWorkersOf(s.agents, agentId)))
  const subs = useConversation((s) => s.subagents[agentId])
  const providers = useApp((s) => s.providers)
  const seqMap = useMemo(() => indexUnifiedChildren(children, subs ?? []), [children, subs])
  if (!showCompleted) return null
  const provName = providers.find((p) => p.id === parentProvider)?.label ?? parentProvider ?? ''
  const allSubs = subs ?? []
  const seenSubIds = new Set<string>()

  const entries: SettledBatchEntry[] = []
  for (const idx of row.indices) {
    const it = items[idx]
    if (!it || it.kind !== 'tool') continue
    const rawSubId = typeof it.detail.subagentId === 'string' ? it.detail.subagentId : undefined
    const prefix = it.callId ? `${it.callId}:` : ''
    let matches = allSubs.filter(
      (s) =>
        (rawSubId && s.id === rawSubId) || (it.callId && (s.id === it.callId || (prefix && s.id.startsWith(prefix)))),
    )
    if (!matches.length && it.summary) {
      const byTitle = allSubs.find((s) => !seenSubIds.has(s.id) && s.title === it.summary)
      if (byTitle) matches = [byTitle]
    }
    if (matches.length > 0) {
      for (const matched of matches) {
        if (seenSubIds.has(matched.id)) continue
        seenSubIds.add(matched.id)
        const status: SettledBatchEntry['status'] =
          matched.status === 'failed' ? 'failed' : matched.status === 'canceled' ? 'canceled' : 'completed'
        const rawTitle = matched.title || it.summary || it.name || t('Sub-agent')
        const seq = seqMap.get(`native:${matched.id}`)
        const nameCtx = {
          ...(seq !== undefined ? { seq } : {}),
          roleKey: 'Native' as const,
          rawTitle,
          providerLabel: provName,
          modelLabel: matched.model,
        }
        entries.push({
          key: matched.id,
          status,
          title: rawTitle,
          titleNode: <ChildDisplayTitle ctx={nameCtx} />,
          originNode: <ChildOriginMark origin={nativeOrigin(matched)} provider={parentProvider} size={13} />,
          avatarNode: <ChildOriginMark origin={nativeOrigin(matched)} provider={parentProvider} size={11.5} />,
          detail: matched.subtitle || undefined,
          onOpen: () => openSubagentView(agentId, matched.id),
        })
      }
      continue
    }
    const status: SettledBatchEntry['status'] =
      it.status === 'failed' ? 'failed' : it.status === 'canceled' ? 'canceled' : 'completed'
    const rawTitle = it.summary || it.name || t('Sub-agent')
    const nameCtx = {
      roleKey: 'Native' as const,
      rawTitle,
      providerLabel: provName,
    }
    entries.push({
      key: it.callId || `sub-${idx}`,
      status,
      title: rawTitle,
      titleNode: <ChildDisplayTitle ctx={nameCtx} />,
      originNode: <ChildOriginMark origin={nativeOrigin({})} provider={parentProvider} size={13} />,
      avatarNode: <ChildOriginMark origin={nativeOrigin({})} provider={parentProvider} size={11.5} />,
    })
  }

  return (
    <SettledSubagentBatchCard
      agentId={agentId}
      foldId={row.id}
      open={row.open}
      entries={entries}
      testId="native-subagent-batch-row"
    />
  )
}

function OrchestrationRunRow({
  agentId,
  items,
  row,
  dockedSubagents = false,
}: {
  agentId: string
  items: Item[]
  row: Extract<Row, { kind: 'orch' }>
  dockedSubagents?: boolean
}) {
  const summary = useMemo(() => summarizeOrchRun(items, row.start, row.end), [items, row.start, row.end])
  if (dockedSubagents && !row.live) {
    return <SettledOrchestrationBatchRow agentId={agentId} items={items} row={row} />
  }
  const namedPhases = summary.phases.filter((p) => p.label).length
  const parts: string[] = []
  if (namedPhases > 1) parts.push(tf(namedPhases === 1 ? '{} phase' : '{} phases', namedPhases))
  parts.push(tf(summary.workers.length === 1 ? '{} worker' : '{} workers', summary.workers.length))
  if (summary.unrecoveredInterruptedCount > 0) parts.push(tf('{} interrupted', summary.unrecoveredInterruptedCount))
  else if (summary.recoveredInterruptedCount > 0) parts.push(tf('{} retried', summary.recoveredInterruptedCount))
  if (summary.failedCount > 0) parts.push(tf('{} failed', summary.failedCount))

  return (
    <div className="my-0.5" data-testid="orchestration-run-row" data-open={row.open || undefined}>
      <button
        type="button"
        onClick={() => setFold(agentId, row.id, !row.open)}
        className="group -mx-2 flex h-7 max-w-[calc(100%+1rem)] items-center gap-1.5 rounded-lg px-2 text-left text-[12.5px] text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground"
      >
        <span className="min-w-0 truncate tabular-nums">{parts.join(' · ')}</span>
        {row.live && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />}
        {row.open ? (
          <ChevronDown className="size-3.5 shrink-0 opacity-65 transition-opacity group-hover:opacity-100" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0 opacity-65 transition-opacity group-hover:opacity-100" />
        )}
      </button>
    </div>
  )
}

function PeerMessageRow({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const fromId = item.from?.agentId
  const fromAgent = useApp((s) => (fromId ? s.agents[fromId] : undefined))
  const providers = useApp((s) => s.providers)
  const provider = item.from?.provider ?? fromAgent?.provider
  const providerLabel = provider ? (providers.find((p) => p.id === provider)?.label ?? provider) : undefined
  const senderTitle = item.from?.title || fromAgent?.title || t('another conversation')
  const canOpen = !!fromId && !!fromAgent && !fromAgent.archived
  const at = item.text.indexOf(CONTEXT_MARK)
  const body = (at >= 0 ? item.text.slice(0, at) : item.text).trim()
  const time = sentAt(item.at)

  return (
    <div className="flex flex-col items-start py-0.5" data-testid="peer-message">
      <div className="group/peer w-full max-w-[88%] overflow-hidden rounded-2xl border border-border/75 bg-card/80 shadow-xs backdrop-blur-md">
        <div className="flex items-center gap-2 border-b border-border/50 bg-muted/30 px-3.5 py-2 select-none">
          {provider ? <Mark provider={provider} size={14} /> : <Bot className="size-3.5 shrink-0 text-primary/80" />}
          {canOpen ? (
            <button
              type="button"
              data-testid="sent-from"
              onClick={() => openAgent(fromId)}
              className="flex min-w-0 items-center gap-1.5 text-left text-[12px] font-medium text-foreground/90 transition-colors hover:text-primary"
            >
              <span className="truncate">{tf('Message from {}', senderTitle)}</span>
              <ChevronRight className="size-3 shrink-0 opacity-60" />
            </button>
          ) : (
            <span data-testid="sent-from" className="min-w-0 truncate text-[12px] font-medium text-foreground/90">
              {tf('Message from {}', senderTitle)}
            </span>
          )}
          {providerLabel && (
            <span className="shrink-0 rounded-full border border-border/65 bg-background/70 px-1.5 py-px text-[10.5px] font-medium text-muted-foreground">
              {providerLabel}
            </span>
          )}
          <span className="flex-1" />
          {time && <span className="text-[11px] text-(--fg-faint) tabular-nums">{time}</span>}
          {body && (
            <button
              type="button"
              aria-label={t('Copy message')}
              title={t('Copy message')}
              onClick={() => {
                void navigator.clipboard.writeText(body)
                notify(t('Copied'))
              }}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/peer:opacity-100 hover:bg-(--hl) hover:text-foreground focus-visible:opacity-100"
              data-find-skip=""
            >
              <Copy className="size-3" />
            </button>
          )}
        </div>
        {body && (
          <div className="selectable px-3.5 py-2.5 text-(length:--message-size) leading-[calc(var(--message-leading)-0.1)] text-foreground">
            <Markdown text={body} />
          </div>
        )}
      </div>
    </div>
  )
}

function UserRow({ item, cwd, agentId }: { item: Extract<Item, { kind: 'user' }>; cwd: string; agentId: string }) {
  const sent = useConversation(() => sentOf(item))
  const found = useTimelineUi((s) => s.pictures[picturesKey(item.messageId, item.text)])
  const providers = useApp((s) => s.providers)
  const [shownIndex, setShownIndex] = useState<number | null>(null)
  const [notes, afterNotes] = splitNotes(item.text)
  const [quotes, rest] = splitQuotes(afterNotes)
  const at = rest.indexOf(CONTEXT_MARK)
  const body = at >= 0 ? rest.slice(0, at).trimEnd() : rest
  const referred = referredNames(rest)
  const parts = segments(body)
  const named = parts.filter((p) => 'chip' in p && isImageName(p.chip)).length
  const pictures = sent?.thumbs.length ? sent.thumbs : (found ?? [])
  const whole = sent?.images.length ? sent.images : found?.length ? found : pictures
  useEffect(() => {
    if (!sent?.images.length && (named > 0 || item.images?.length || sent?.thumbs.length)) {
      findPictures(cwd, agentId, item.messageId, item.text)
    }
  }, [sent, named, cwd, agentId, item.messageId, item.text, item.images])
  const unnamed = pictures.slice(named)
  const unnamedNames = unnamed.map((_, i) => item.images?.[named + i] ?? `image-${named + i + 1}.png`)
  const shown = shownIndex !== null ? (whole[shownIndex] ?? pictures[shownIndex] ?? null) : null
  let picture = 0
  return (
    <div className="flex flex-col items-end" data-prompt="" data-testid="user-message">
      <div className="flex max-w-[82%] flex-col items-end gap-1.5">
        {item.from && <SentFrom from={item.from} />}
        {notes.length > 0 && <SentNotes notes={notes} />}
        {quotes.length > 0 &&
          (body.trim() ? (
            <SentQuotes quotes={quotes} />
          ) : (
            <div className="group/user flex flex-col items-end gap-1">
              <SentQuotes quotes={quotes} />
              <UserActions item={item} />
            </div>
          ))}
        {!body.trim() && unnamed.length > 0 && (
          <div className="user-bubble rounded-(--bubble-radius) bg-(--bubble) px-[14px] py-[9px] text-(length:--message-size) leading-[calc(var(--message-leading)-0.13)] text-(--bubble-fg)">
            {unnamed.map((url, i) => (
              <SentChip
                key={`p${i}`}
                name={unnamedNames[i]}
                thumb={url}
                big={whole[named + i]}
                onOpen={() => setShownIndex(named + i)}
              />
            ))}
          </div>
        )}
        {body.trim() && (
          <div className="group/user flex max-w-full min-w-0 flex-col items-end gap-1">
            <div className="user-bubble selectable rounded-(--bubble-radius) bg-(--bubble) px-[14px] py-[9px] text-(length:--message-size) leading-[calc(var(--message-leading)-0.13)] max-w-full whitespace-pre-wrap break-words text-(--bubble-fg) [overflow-wrap:anywhere]">
              {parts.map((p, i) => {
                if ('text' in p) {
                  return splitPullRequestLinks(p.text).map((part, j) =>
                    'text' in part ? (
                      splitConversationMentions(part.text, referred).map((c, l) =>
                        'text' in c ? (
                          splitModelMentions(c.text, providers).map((seg, k) =>
                            'text' in seg ? (
                              <span key={`${i}-${j}-${l}-${k}`}>{seg.text}</span>
                            ) : (
                              <SentModelChip key={`${i}-${j}-${l}-${k}`} mention={seg.mention} />
                            ),
                          )
                        ) : (
                          <SentConversationChip key={`${i}-${j}-${l}`} name={c.conversation} />
                        ),
                      )
                    ) : (
                      <PullRequestChip key={`${i}-${j}`} pr={part.pr} agentId={agentId} onBubble />
                    ),
                  )
                }
                const imageIndex = isImageName(p.chip) ? picture++ : -1
                const thumb = imageIndex >= 0 ? pictures[imageIndex] : undefined
                const big = thumb ? (whole[imageIndex] ?? thumb) : undefined
                return (
                  <SentChip
                    key={i}
                    name={p.chip}
                    thumb={thumb}
                    big={big}
                    onOpen={() => imageIndex >= 0 && setShownIndex(imageIndex)}
                  />
                )
              })}
              {unnamed.length > 0 && ' '}
              {unnamed.map((url, i) => (
                <SentChip
                  key={`p${i}`}
                  name={unnamedNames[i]}
                  thumb={url}
                  big={whole[named + i]}
                  onOpen={() => setShownIndex(named + i)}
                />
              ))}
              {sent?.files
                .filter((name) => !parts.some((p) => 'chip' in p && p.chip === name))
                .map((name, i) => (
                  <SentChip key={`f${i}`} name={name} onOpen={() => {}} />
                ))}
            </div>
            <UserActions item={item} />
          </div>
        )}
        <MessageTime at={item.at} />
      </div>
      <ImageViewer url={shown} onClose={() => setShownIndex(null)} />
    </div>
  )
}

function QuoteWithCopy({ markdown, words }: { markdown: string; words: string }) {
  return (
    <div className="group/quote relative">
      <div className="pr-8">
        <Markdown text={markdown} />
      </div>
      <button
        type="button"
        aria-label={t('Copy quote')}
        title={t('Copy quote')}
        onClick={() => {
          void navigator.clipboard.writeText(words)
          notify(t('Copied'))
        }}
        className="absolute -top-0.5 right-0 flex size-7 items-center justify-center rounded-md bg-background text-muted-foreground opacity-0 group-hover/quote:opacity-100 hover:bg-(--hl)"
        data-find-skip=""
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  )
}

function AssistantRow({
  item,
  items,
  streaming,
  turnEnd,
  turnLive,
  turnMeta,
  turnDuration,
  live,
  dockedSubagents,
}: {
  item: Extract<Item, { kind: 'assistant' }>
  items: Item[]
  streaming: boolean
  turnEnd: boolean
  turnLive: boolean
  turnMeta?: TurnMeta
  turnDuration: TurnDurationPlacement
  live?: Agent
  dockedSubagents?: boolean
}) {
  const me = useRef<HTMLDivElement>(null)
  const pieces = useMemo(() => (streaming ? [] : quotePieces(item.text)), [streaming, item.text])
  const quoted = pieces.some((p) => p.quoted !== undefined)
  const bottomClock = isBottomTurnDuration(turnDuration)
  const settledMeta = !turnLive && turnMeta && !turnMeta.live ? turnMeta : undefined
  const trivial = !settledMeta || isTrivialTurn(settledMeta)
  const hasSummary = !!settledMeta && !!formatTurnMeta(settledMeta, isZh())
  const leftPersistent = turnDuration === 'bottom-left' && !trivial && hasSummary
  const rightPersistent = turnDuration === 'bottom-right' && !trivial && hasSummary
  const hoverCompact = bottomClock && !!settledMeta && trivial && settledMeta.took !== undefined
  const hoverTrace = turnDuration === 'off' && !!settledMeta && settledMeta.hasWork
  return (
    <div ref={me} className="group/reply relative font-(family-name:--read-font)" data-testid="assistant-message">
      {quoted ? (
        <div className="flex flex-col gap-3">
          {pieces.map((p, i) =>
            p.quoted !== undefined ? (
              <QuoteWithCopy key={i} markdown={p.markdown} words={p.quoted} />
            ) : (
              <Markdown key={i} text={p.markdown} />
            ),
          )}
        </div>
      ) : (
        <Markdown text={item.text} streaming={streaming} />
      )}
      {turnEnd ? (
        <div className="mt-0.5 flex min-h-7 items-center gap-1.5 select-none" data-find-skip="">
          {live ? (
            <LiveRow agent={live} items={items} inline placement={turnDuration} dockedSubagents={dockedSubagents} />
          ) : (
            <>
              {leftPersistent && settledMeta && (
                <TurnMetaButton items={items} meta={settledMeta} align="start" flushLeft />
              )}
              <MessageTime at={item.at} />
              <ReplyActions
                text={item.text}
                at={item.at}
                shown={!streaming}
                root={me}
                inline
                flushLeft={!leftPersistent}
                extra={
                  turnDuration === 'bottom-left' && hoverCompact && settledMeta ? (
                    <TurnMetaButton items={items} meta={settledMeta} align="start" compact />
                  ) : hoverTrace && settledMeta ? (
                    <TurnMetaButton items={items} meta={settledMeta} align="start" traceOnly />
                  ) : undefined
                }
              />
              {rightPersistent && settledMeta && (
                <div className="ml-auto flex items-center">
                  <TurnMetaButton items={items} meta={settledMeta} align="end" flushRight />
                </div>
              )}
              {turnDuration === 'bottom-right' && hoverCompact && settledMeta && (
                <div className="ml-auto flex items-center">
                  <TurnMetaButton items={items} meta={settledMeta} align="end" flushRight compact hoverOnly />
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <MessageTime at={item.at} />
      )}
    </div>
  )
}

function ReasoningRow({ item, live }: { item: Extract<Item, { kind: 'reasoning' }>; live: boolean }) {
  const key = Array.from(item.text).slice(0, 80).join('')
  const open = useTimelineUi((s) => !!s.openThoughts[key])
  if (!item.text.trim()) return null
  return (
    <div data-find-skip="">
      <button
        type="button"
        aria-label={t('Thinking')}
        onClick={() => toggleThought(key)}
        className="-mx-2 flex min-h-[30px] w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left select-none hover:bg-(--hl)"
      >
        <ToolGlyph kind="thinking" />
        <span className={cn('shrink-0 text-[12px] text-muted-foreground', live && 'light-sweep-text')}>
          {live ? t('Thinking…') : t('Thinking')}
        </span>
        <span className="size-[3px] shrink-0 rounded-full bg-(--fg-faint)" />
        <span className="min-w-0 flex-1 truncate text-[12px] text-(--fg-faint)">{gist(item.text, live)}</span>
        <ChevronDown
          className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-180')}
        />
      </button>
      {open && (
        <div className="selectable pt-0.5 pb-1 pl-[30px] text-[13px] leading-[19px] whitespace-pre-wrap text-muted-foreground">
          {item.text.trim()}
        </div>
      )}
    </div>
  )
}

function CompactionRow({ item }: { item: Compaction }) {
  const [open, setOpen] = useState(false)
  const { title, trigger, change, tokens } = compactionLabels(item)
  const failed = item.status === 'failed'
  const detail = failed ? item.error : change !== tokens ? tokens : ''
  const content = (
    <>
      {item.status === 'loading' ? (
        <LoaderCircle className="size-3.5 motion-safe:animate-spin text-primary" />
      ) : failed ? (
        <CircleAlert className="size-3.5 text-destructive" />
      ) : (
        <Layers className={cn('size-3.5', item.status === 'completed' && 'text-(--ok)')} />
      )}
      <span className={cn('font-medium', failed && 'text-destructive')}>{title}</span>
      {change && <span className="text-(--fg-faint)">·</span>}
      {change && <span className="font-mono text-foreground/85 tabular-nums">{change}</span>}
      {trigger && <span className="text-(--fg-faint)">· {trigger}</span>}
      {detail && <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} />}
    </>
  )
  const style = 'flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-md px-1.5 py-1'
  return (
    <div
      data-testid="compaction"
      data-status={item.status}
      className="my-1 flex flex-col items-center text-[12px] text-muted-foreground"
      aria-live="polite"
    >
      <div className="flex w-full items-center gap-2">
        <span className="h-px flex-1 bg-border/70" />
        {detail ? (
          <button
            type="button"
            aria-expanded={open}
            className={cn(style, 'hover:bg-muted hover:text-foreground')}
            onClick={() => setOpen(!open)}
          >
            {content}
          </button>
        ) : (
          <div className={style}>{content}</div>
        )}
        <span className="h-px flex-1 bg-border/70" />
      </div>
      {detail && open && (
        <p className="selectable max-w-full text-center break-words [overflow-wrap:anywhere]">{detail}</p>
      )}
    </div>
  )
}

function HandoffRow({ item }: { item: Extract<Item, { kind: 'handoff' }> }) {
  const [open, setOpen] = useState(false)
  const providers = useApp((s) => s.providers)
  const labelOf = (provider: string, model?: string) => formatModelDisplay(provider, model, providers)
  return (
    <div className="my-2 flex flex-col items-center gap-1.5 select-none" data-testid="handoff-divider">
      <div className="flex w-full items-center gap-2">
        <span className="h-px flex-1 bg-border/70" />
        <button
          type="button"
          onClick={() => item.summary && setOpen(!open)}
          className={cn(
            'flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 py-1 text-[11.5px] text-muted-foreground',
            item.summary && 'hover:border-primary/40 hover:text-foreground',
          )}
        >
          {item.fromProvider && <Mark provider={item.fromProvider} size={15} />}
          <span className="max-w-44 truncate">{labelOf(item.fromProvider, item.fromModel)}</span>
          <ArrowRight className="size-3 shrink-0 text-primary" />
          <Mark provider={item.toProvider} size={15} />
          <span className="max-w-44 truncate font-medium text-foreground">
            {labelOf(item.toProvider, item.toModel)}
          </span>
          {item.summary && <ChevronDown className={cn('size-3 shrink-0 transition-transform', open && 'rotate-180')} />}
        </button>
        <span className="h-px flex-1 bg-border/70" />
      </div>
      {open && item.summary && (
        <div className="selectable w-full rounded-lg border border-border/60 bg-muted/30 px-3 py-2 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap text-muted-foreground">
          {item.summary}
        </div>
      )}
    </div>
  )
}

function turnHasProgress(items: Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') return false
    if (it.kind === 'tool' || (it.kind === 'assistant' && it.text.trim())) return true
  }
  return false
}

function retryOrContinue(agentId: string, items: Item[]): void {
  const agent = useApp.getState().agents[agentId]
  const behavior = agent && isRunning(agent) ? 'interrupt' : undefined
  if (turnHasProgress(items)) {
    void deliver(agentId, t('Continue'), [], [], behavior)
    return
  }
  const last = [...items]
    .reverse()
    .find(
      (i): i is Extract<Item, { kind: 'user' }> => i.kind === 'user' && i.source !== 'orchestration' && !!i.text.trim(),
    )
  if (!last) return
  void deliver(agentId, last.text, [], [], behavior)
}

function RetryButton({ tone, label = t('Retry'), onClick }: { tone: string; label?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 active:opacity-60"
      style={{ background: `color-mix(in oklab, ${tone} 12%, transparent)`, color: tone }}
    >
      <RotateCw className="size-3" />
      <span className="text-[12px] font-semibold">{label}</span>
    </button>
  )
}

function ContinuesAt({ agentId }: { agentId: string }) {
  const at = useApp((s) => s.agents[agentId]?.continueAt)
  if (!at) return null
  return (
    <div className="flex min-h-[26px] items-center gap-2" data-testid="continues-at">
      <Clock className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="text-[12px] text-muted-foreground">
        {tf('Continues by itself at {}', chatTime(at, undefined, isZh()))}
      </span>
      <button
        type="button"
        onClick={() => cancelContinue(agentId)}
        className="flex h-6 shrink-0 items-center rounded-full px-2 text-[12px] font-medium text-muted-foreground hover:bg-(--hl) hover:text-foreground"
      >
        {t("Don't continue")}
      </button>
    </div>
  )
}

interface RowProps {
  row: Row
  items: Item[]
  agentId: string
  agent?: Agent
  running: boolean
  cwd: string
  readOnly: boolean
  dockedSubagents?: boolean
  turnDuration: TurnDurationPlacement
  inlineLive: boolean
  isLast: boolean
  turnLive: boolean
}

export function areRowPropsEqual(prev: RowProps, next: RowProps): boolean {
  if (
    prev.row.kind !== next.row.kind ||
    prev.agentId !== next.agentId ||
    prev.cwd !== next.cwd ||
    prev.readOnly !== next.readOnly ||
    prev.dockedSubagents !== next.dockedSubagents ||
    prev.turnDuration !== next.turnDuration
  ) {
    return false
  }
  switch (prev.row.kind) {
    case 'live':
      return false
    case 'time':
      return prev.row.at === (next.row as Extract<Row, { kind: 'time' }>).at
    case 'thought': {
      const n = next.row as Extract<Row, { kind: 'thought' }>
      return (
        prev.row.id === n.id &&
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        prev.row.open === n.open &&
        prev.row.live === n.live
      )
    }
    case 'turn-meta': {
      const n = next.row as Extract<Row, { kind: 'turn-meta' }>
      if (prev.row.position !== n.position || !sameTurnMeta(prev.row.meta, n.meta)) return false
      if (n.meta.live && prev.agent?.lastUserMessageAt !== next.agent?.lastUserMessageAt) return false
      return sameSlice(prev.items, next.items, n.meta.start, n.meta.end)
    }
    case 'group':
    case 'work': {
      const n = next.row as Extract<Row, { kind: 'group' | 'work' }>
      const pg = prev.row.group
      const ng = n.group
      return (
        pg.id === ng.id &&
        pg.start === ng.start &&
        pg.end === ng.end &&
        pg.live === ng.live &&
        pg.open === ng.open &&
        sameSlice(prev.items, next.items, pg.start, pg.end)
      )
    }
    case 'orch': {
      const n = next.row as Extract<Row, { kind: 'orch' }>
      return (
        prev.row.id === n.id &&
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        prev.row.live === n.live &&
        prev.row.open === n.open &&
        prev.row.workerCount === n.workerCount &&
        prev.row.problemCount === n.problemCount &&
        sameSlice(prev.items, next.items, prev.row.start, prev.row.end)
      )
    }
    case 'subagents': {
      const n = next.row as Extract<Row, { kind: 'subagents' }>
      return (
        prev.row.id === n.id &&
        prev.row.open === n.open &&
        prev.row.indices.length === n.indices.length &&
        prev.row.indices.every((idx, k) => idx === n.indices[k] && prev.items[idx] === next.items[idx])
      )
    }
    case 'changes':
    case 'made':
    case 'artifacts': {
      const n = next.row as Extract<Row, { kind: 'changes' | 'made' | 'artifacts' }>
      return (
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        sameSlice(prev.items, next.items, prev.row.start, prev.row.end)
      )
    }
    case 'item': {
      const n = next.row as Extract<Row, { kind: 'item' }>
      if (
        prev.row.index !== n.index ||
        prev.row.grouped !== n.grouped ||
        prev.row.turnEnd !== n.turnEnd ||
        prev.inlineLive !== next.inlineLive ||
        prev.isLast !== next.isLast ||
        prev.turnLive !== next.turnLive ||
        !sameTurnMeta(prev.row.turnMeta, n.turnMeta)
      ) {
        return false
      }
      if (next.inlineLive) return false
      const prevItem = prev.items[prev.row.index]
      const nextItem = next.items[n.index]
      if (prevItem !== nextItem) return false
      if (n.turnMeta && !sameSlice(prev.items, next.items, n.turnMeta.start, n.turnMeta.end)) return false
      if ((prev.isLast || next.isLast) && prev.running !== next.running) return false
      if (next.isLast && (prevItem?.kind === 'error' || prevItem?.kind === 'retry') && prev.items !== next.items) {
        return false
      }
      return true
    }
  }
}

function MadeRow({ items, start, end, cwd }: { items: Item[]; start: number; end: number; cwd: string }) {
  const prevRef = useRef<string[]>([])
  const paths = useMemo(() => {
    const next = turnMade(items, start, end, cwd)
    const prev = prevRef.current
    if (prev.length === next.length && prev.every((p, i) => p === next[i])) return prev
    prevRef.current = next
    return next
  }, [items, start, end, cwd])
  return <MadeCards paths={paths} />
}

function ArtifactsRow({ items, start, end, cwd }: { items: Item[]; start: number; end: number; cwd: string }) {
  const prevRef = useRef<ReturnType<typeof turnArtifacts>>([])
  const list = useMemo(() => {
    const next = turnArtifacts(items, start, end, cwd)
    const prev = prevRef.current
    if (
      prev.length === next.length &&
      prev.every(
        (a, i) =>
          a.path === next[i].path && a.summary === next[i].summary && a.requestFeedback === next[i].requestFeedback,
      )
    ) {
      return prev
    }
    prevRef.current = next
    return next
  }, [items, start, end, cwd])
  return <ArtifactCards items={list} />
}

const RowView = memo(function RowView({
  row,
  items,
  agentId,
  agent,
  running,
  cwd,
  readOnly,
  dockedSubagents,
  turnDuration,
  inlineLive,
  isLast,
  turnLive,
}: RowProps) {
  switch (row.kind) {
    case 'time': {
      const label = chatTime(row.at, undefined, isZh())
      if (!label) return null
      return (
        <div
          className="py-1 text-center text-[12px] text-(--fg-faint) tabular-nums select-none"
          data-find-skip=""
          data-testid="time-divider"
        >
          {label}
        </div>
      )
    }
    case 'live':
      return agent ? (
        <LiveRow agent={agent} items={items} placement={turnDuration} dockedSubagents={dockedSubagents} />
      ) : null
    case 'thought':
      return <ThinkingLine agentId={agentId} id={row.id} open={row.open} live={row.live} />
    case 'turn-meta':
      return (
        <TurnMetaRow
          agentId={agentId}
          runHint={agent?.lastUserMessageAt || undefined}
          items={items}
          meta={row.meta}
          placement={turnDuration}
          position={row.position}
        />
      )
    case 'work':
      return row.group.live ? null : <WorkLine agentId={agentId} items={items} group={row.group} />
    case 'orch':
      return <OrchestrationRunRow agentId={agentId} items={items} row={row} dockedSubagents={dockedSubagents} />
    case 'subagents':
      return <NativeSubagentBatchRow agentId={agentId} items={items} row={row} />
    case 'group':
      return <GroupLine agentId={agentId} items={items} group={row.group} />
    case 'changes':
      return <ChangesCard items={items} start={row.start} end={row.end} />
    case 'made':
      return <MadeRow items={items} start={row.start} end={row.end} cwd={cwd} />
    case 'artifacts':
      return <ArtifactsRow items={items} start={row.start} end={row.end} cwd={cwd} />
  }
  const item = items[row.index]
  if (!item) return null
  const last = isLast
  switch (item.kind) {
    case 'user':
      return item.source === 'orchestration' ? (
        <OrchestrationDeliveryRow agentId={agentId} item={item} />
      ) : item.source === 'limit' ? (
        <p className="text-center text-[12px] text-(--fg-faint) select-none">
          {t('Usage limit lifted · continued by itself')}
        </p>
      ) : item.source === 'peer' ? (
        <PeerMessageRow item={item} />
      ) : (
        <UserRow item={item} cwd={cwd} agentId={agentId} />
      )
    case 'assistant': {
      return (
        <AssistantRow
          item={item}
          items={items}
          streaming={running && last}
          turnEnd={row.turnEnd}
          turnLive={turnLive}
          turnMeta={row.turnMeta}
          turnDuration={turnDuration}
          live={inlineLive && agent ? agent : undefined}
          dockedSubagents={dockedSubagents}
        />
      )
    }
    case 'reasoning':
      return <ReasoningRow item={item} live={running && last} />
    case 'tool':
      return <ToolRow tool={item} />
    case 'todo': {
      return <TodoCard lines={item.lines} running={turnLive} />
    }
    case 'error':
      return (
        <>
          <div className="flex min-h-[26px] items-center gap-2">
            <CircleAlert className="size-3.5 shrink-0 text-(--danger)" />
            <span className="selectable flex-1 text-[12px] leading-[19px] whitespace-pre-wrap break-words text-muted-foreground">
              {item.message}
            </span>
            {last && !running && !readOnly && (
              <RetryButton
                tone="var(--danger)"
                label={turnHasProgress(items) ? t('Continue') : t('Retry')}
                onClick={() => retryOrContinue(agentId, items)}
              />
            )}
          </div>
          {last && !running && !readOnly && <ContinuesAt agentId={agentId} />}
        </>
      )
    case 'retry': {
      const hostActive = running && last && item.source === 'aries'
      const hostWaiting = hostActive && !item.resuming
      return (
        <div className="flex min-h-[34px] items-center gap-2 rounded-lg bg-(--warn)/8 px-3 py-1 select-none">
          <RotateCw className={cn('size-3.5 shrink-0 text-(--warn)', running && last && 'animate-spin')} />
          <span className="flex-1 text-[12px] text-(--warn)">{retryWords(item, running && last)}</span>
          {last && !readOnly && hostActive && (
            <>
              {hostWaiting && (
                <RetryButton
                  tone="var(--warn)"
                  label={t('Retry now')}
                  onClick={() => {
                    void retryRecovery(agentId)
                  }}
                />
              )}
              <button
                type="button"
                onClick={() => stopAgent(agentId)}
                className="flex h-6 shrink-0 items-center rounded-full px-2 text-[12px] font-medium text-muted-foreground hover:bg-(--hl) hover:text-foreground"
              >
                {t('Stop')}
              </button>
            </>
          )}
          {last && !readOnly && !hostActive && (
            <RetryButton tone="var(--warn)" onClick={() => retryOrContinue(agentId, items)} />
          )}
        </div>
      )
    }
    case 'notice':
      return <p className="text-center text-[12px] text-(--fg-faint) select-none">{t(item.message)}</p>
    case 'compaction':
      return <CompactionRow item={item} />
    case 'handoff':
      return <HandoffRow item={item} />
  }
}, areRowPropsEqual)

const STICK_PX = 40
const SETTLE_MS = 700

export function shouldDetachStick(
  gap: number,
  stickPending: boolean,
  scrollTop: number,
  lastScrollTop: number,
): boolean {
  if (gap < STICK_PX) return false
  if (stickPending && scrollTop >= lastScrollTop) return false
  return true
}

export function createStickScheduler(
  schedule: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
  cancel: (id: number) => void = (id) => cancelAnimationFrame(id),
) {
  let rafId: number | null = null
  return {
    schedule(run: () => void) {
      if (rafId !== null) return
      rafId = schedule(() => {
        rafId = null
        run()
      })
    },
    cancel() {
      if (rafId === null) return
      cancel(rafId)
      rafId = null
    },
    isPending() {
      return rafId !== null
    },
  }
}

const NO_FOLDS: Record<string, boolean> = {}
const NO_ITEMS: Item[] = []
const TAIL_UNCONTAINED_ROWS = 12

export function isRowBeforeSplit(row: Row, splitAt: number): boolean {
  if (splitAt <= 0) return false
  switch (row.kind) {
    case 'live':
    case 'time':
      return false
    case 'item':
      return row.index < splitAt && (!row.turnMeta || row.turnMeta.end <= splitAt)
    case 'thought':
    case 'orch':
    case 'changes':
    case 'made':
    case 'artifacts':
      return row.end <= splitAt
    case 'subagents':
      return row.indices.length > 0 && row.indices[row.indices.length - 1] < splitAt
    case 'turn-meta':
      return !row.meta.live && row.meta.end <= splitAt
    case 'group':
    case 'work':
      return !row.group.live && row.group.end <= splitAt
  }
}

export function Timeline(props: {
  agentId: string
  timeline?: TimelineState
  running: boolean
  footer?: React.ReactNode
  scrollRef?: React.RefObject<HTMLDivElement | null>
  onFarFromEnd?: (far: boolean) => void
  readOnly?: boolean
  dockedTodos?: boolean
  dockedSubagents?: boolean
}) {
  const {
    agentId,
    running,
    footer,
    scrollRef,
    onFarFromEnd,
    readOnly = false,
    dockedTodos = false,
    dockedSubagents = false,
  } = props
  const hasTimelineProp = 'timeline' in props
  const storeTimeline = useApp((s) => (hasTimelineProp ? undefined : s.timelines[agentId]))
  const timeline = hasTimelineProp ? props.timeline : storeTimeline
  const own = useRef<HTMLDivElement>(null)
  const scroller = scrollRef ?? own
  const body = useRef<HTMLDivElement>(null)
  const ctx = useContext(TimelineActionsContext)
  const far = useRef(false)
  const onFarFromEndRef = useRef(onFarFromEnd)
  onFarFromEndRef.current = onFarFromEnd
  const atEnd = useRef(true)
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const stick = useRef<ReturnType<typeof createStickScheduler> | null>(null)
  if (!stick.current) stick.current = createStickScheduler()
  const prevAgentId = useRef<string | null>(null)
  const prevItemCount = useRef(0)
  const lastScrollTop = useRef(0)
  const settledRef = useRef<{ agentId: string; splitAt: number; items: Item[] }>({
    agentId: '',
    splitAt: 0,
    items: NO_ITEMS,
  })
  const items = timeline?.items ?? NO_ITEMS
  const agent = useApp((s) => s.agents[agentId])
  const dir = useApp((s) => (agent?.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined))
  const cwd = dir ?? agent?.cwd ?? ''
  const display = useSettings((s) => s.toolCalls ?? 'quiet')
  const turnDuration = useSettings((s) => s.turnDuration ?? 'bottom-left')
  const folds = useTimelineUi((s) => s.folds[agentId] ?? NO_FOLDS)
  const goTo = useTimelineUi((s) => (s.goTo?.agentId === agentId ? s.goTo : null))

  const [prevRunning, setPrevRunning] = useState(running)
  const [settling, setSettling] = useState(false)
  if (prevRunning !== running) {
    setPrevRunning(running)
    setSettling(prevRunning && !running)
  }
  useEffect(() => {
    if (!running) clearLiveTurnStart(agentId)
  }, [running, agentId])

  useEffect(() => {
    if (!settling) return
    const timer = setTimeout(() => setSettling(false), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [settling])

  const lastHumanUserIndex = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'user' && it.source !== 'orchestration' && it.source !== 'peer' && it.source !== 'limit') return i
    }
    return -1
  }, [items])

  const splitAt = lastHumanUserIndex > 0 ? lastHumanUserIndex : 0
  let settledItems = settledRef.current.items
  if (
    settledRef.current.agentId !== agentId ||
    settledRef.current.splitAt !== splitAt ||
    !sameSlice(settledRef.current.items, items, 0, splitAt)
  ) {
    settledItems = splitAt > 0 ? items.slice(0, splitAt) : NO_ITEMS
    settledRef.current = { agentId, splitAt, items: settledItems }
  }

  const { rows, inlineLiveIndex } = useMemo(() => {
    const list = foldAs(items, running, folds, display, { dockedTodos, dockedSubagents, turnDuration, settling })
    const tail = list[list.length - 1]
    const inlineIdx =
      running && !readOnly && tail?.kind === 'item' && tail.turnEnd && items[tail.index]?.kind === 'assistant'
        ? tail.index
        : undefined
    if (running && !readOnly && inlineIdx === undefined) list.push({ kind: 'live' })
    return { rows: list, inlineLiveIndex: inlineIdx }
  }, [items, running, settling, folds, display, turnDuration, readOnly, dockedTodos, dockedSubagents])

  useEffect(() => () => stick.current?.cancel(), [])

  useLayoutEffect(() => {
    stick.current?.cancel()
    atEnd.current = true
    anchor.current = null
    lastScrollTop.current = 0
    if (far.current) {
      far.current = false
      onFarFromEndRef.current?.(false)
    }
  }, [agentId])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const switched = prevAgentId.current !== agentId
    const appeared = prevItemCount.current === 0 && items.length > 0
    prevAgentId.current = agentId
    prevItemCount.current = items.length
    if (anchor.current) {
      stick.current?.cancel()
      el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height)
      lastScrollTop.current = el.scrollTop
      anchor.current = null
    } else if (atEnd.current) {
      if (switched || appeared) {
        stick.current?.cancel()
        el.scrollTop = el.scrollHeight
        lastScrollTop.current = el.scrollTop
      } else {
        stick.current?.schedule(() => {
          const node = scroller.current
          if (node && atEnd.current && !anchor.current) {
            node.scrollTop = node.scrollHeight
            lastScrollTop.current = node.scrollTop
          }
        })
      }
    }
  }, [rows, items.length, agentId, scroller])

  const older = () => {
    const el = scroller.current
    if (!el || readOnly || !timeline?.hasOlder || timeline.loadingOlder) return
    stick.current?.cancel()
    anchor.current = { height: el.scrollHeight, top: el.scrollTop }
    void loadOlder(agentId)
  }

  const hasOlder = !!timeline?.hasOlder
  useEffect(() => {
    if (!hasOlder) return
    const el = scroller.current
    if (!el || !el.clientHeight) return
    const short = el.scrollHeight <= el.clientHeight
    if (short || (!atEnd.current && el.scrollTop < STICK_PX)) older()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, hasOlder, agentId])

  useEffect(() => {
    if (!goTo) return
    const el = scroller.current?.querySelector<HTMLElement>(`[data-row="${goTo.index}"]`)
    if (el && scroller.current) {
      stick.current?.cancel()
      scroller.current.scrollTo({ top: el.offsetTop - 16, behavior: 'smooth' })
    }
  }, [goTo, scroller])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const prevTop = lastScrollTop.current
    lastScrollTop.current = el.scrollTop
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    const detach = shouldDetachStick(gap, !!stick.current?.isPending(), el.scrollTop, prevTop)
    atEnd.current = !detach
    if (detach) stick.current?.cancel()
    if (onFarFromEnd && gap > el.clientHeight !== far.current) {
      far.current = !far.current
      onFarFromEnd(far.current)
    }
    if (el.scrollTop < 400) older()
  }

  const loading = !!timeline?.loading && items.length === 0

  return (
    <div
      ref={scroller}
      onScroll={onScroll}
      className="timeline scroll-thin relative flex-1 overflow-y-auto"
      data-testid="timeline"
    >
      {timeline?.loadingOlder && (
        <div className="sticky top-2 z-10 flex h-0 justify-center">
          <WorkingMark className="size-5" />
        </div>
      )}
      {loading && (
        <div className="flex h-full items-center justify-center pb-24">
          <WorkingMark className="size-6" />
        </div>
      )}
      {timeline?.error && items.length === 0 && (
        <p className="py-16 text-center text-[12px] text-(--danger)">{timeline.error}</p>
      )}
      <div ref={body} className="rail-gutter relative mx-auto w-full max-w-(--content-width) pt-4 pb-4">
        {rows.map((row, i) => {
          const prev = rows[i - 1]
          const rowItem = row.kind === 'item' ? items[row.index] : undefined
          const kind = rowItem?.kind
          const isHumanUser =
            rowItem?.kind === 'user' &&
            rowItem.source !== 'orchestration' &&
            rowItem.source !== 'peer' &&
            rowItem.source !== 'limit'
          const step =
            row.kind === 'group' ||
            row.kind === 'work' ||
            row.kind === 'thought' ||
            kind === 'tool' ||
            kind === 'reasoning'
          const grouped = row.kind === 'item' && row.grouped
          const orchNested = (row.kind === 'item' || row.kind === 'group') && !!row.orchNested
          const orchNarration = row.kind === 'item' && !!row.orchNested && kind === 'assistant'
          const settledRow = isRowBeforeSplit(row, splitAt)
          const rowItems = settledRow ? settledItems : items
          const containRow = settledRow && i < rows.length - TAIL_UNCONTAINED_ROWS
          return (
            <div
              key={rowKey(row)}
              data-row={row.kind === 'item' ? row.index : undefined}
              data-orch-nested={orchNested || undefined}
              className={cn(
                'relative px-6',
                containRow && 'timeline-row-settled',
                step
                  ? row.kind === 'thought' || (display === 'quiet' && row.kind === 'group')
                    ? 'py-1'
                    : 'py-px'
                  : 'py-0.5',
                row.kind === 'time' && i > 0 && 'pt-4',
                isHumanUser && row.kind === 'item' && row.index > 0 && prev?.kind !== 'time' && 'pt-5',
                grouped && 'pl-12',
                orchNested && !grouped && 'pl-10',
                orchNarration && 'opacity-80',
              )}
            >
              {(grouped || orchNested) && (
                <span
                  className={cn(
                    'absolute inset-y-0 left-[30px] w-px',
                    orchNested && !grouped ? 'bg-border/75' : 'bg-border',
                  )}
                />
              )}
              <RowView
                row={row}
                items={rowItems}
                agentId={agentId}
                agent={agent}
                running={running}
                cwd={cwd}
                readOnly={readOnly}
                dockedSubagents={dockedSubagents}
                turnDuration={turnDuration}
                inlineLive={row.kind === 'item' && row.index === inlineLiveIndex}
                isLast={row.kind === 'item' && row.index === items.length - 1}
                turnLive={running && row.kind === 'item' && row.index > lastHumanUserIndex}
              />
            </div>
          )
        })}
        {footer}
        {ctx && !ctx.readOnly && <NoteLayer agentId={ctx.agentId} root={body} />}
      </div>
    </div>
  )
}
