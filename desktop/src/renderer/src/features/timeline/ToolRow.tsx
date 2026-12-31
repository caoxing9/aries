import {
  ArrowUpRight,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleX,
  Copy,
  FileText,
  Globe,
  ListTodo,
  LoaderCircle,
  MessageSquare,
  Monitor,
  Pencil,
  Search,
  Sparkles,
  SquareTerminal,
  Users,
  Workflow,
  Wrench,
  X,
  XCircle,
} from 'lucide-react'
import { memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { t, tf } from '@/i18n'
import { type Agent, isSupervisedWorker, supervisedWorkersOf } from '@aries/core/model'
import {
  childDistinctBadge,
  indexUnifiedChildren,
  nativeAsChild,
  nativeOrigin,
  nativeSubagentSubtitle,
} from '@aries/core/subagents'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { client, notify, openAgent, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { openPathFromConversation } from '@/features/terminal/files'
import { Mark } from '../composer/marks'
import { TimelineActionsContext } from '../conversation/MessageActions'
import { useConversation } from '../conversation/store'
import { ChildDisplayTitle, ChildOriginBadge, ChildOriginMark } from '../orchestration/ChildOrigin'
import { openSubagentView, openWorkerView } from '../orchestration/store'
import { type DiffLine, diffEntriesOf } from '@aries/core/diff'
import { isOrchestrationTool, linesOf, targetShown } from '@aries/core/fold'
import { isCut, type Subagent, wholeTool, withoutMark } from '@aries/core/conversation'
import { genericToolDetailPanels, hasBody, type ToolArtifact, toolArtifactOf, toolVerb } from '@aries/core/tools'
import { extractProposedTodoId, isAriesTodoProposeTool } from '../todos/lib'
import { TodoProposalCard } from '../todos/TodoProposalCard'
import { describeOrchestrationTool, orchestrationToolWorkerId } from '@aries/core/orchTool'
import { isOrchToolFailed } from '@aries/core/turnSubagents'
import { openPageFromConversation, toggleTool, useTimelineUi } from './store'

type Tool = Extract<Item, { kind: 'tool' }>
type Json = Record<string, unknown>

const ICONS: Record<string, typeof Wrench> = {
  shell: SquareTerminal,
  read: FileText,
  edit: Pencil,
  write: Pencil,
  search: Search,
  fetch: Globe,
  sub_agent: Bot,
  workflow: Workflow,
  plan: ListTodo,
  thinking: Brain,
  said: MessageSquare,
  computer: Monitor,
}

export function ToolGlyph({ kind, name = '', size = 22 }: { kind: string; name?: string; size?: number }) {
  const Icon = ICONS[kind] ?? (name.toLowerCase().includes('todo') ? ListTodo : Wrench)
  return (
    <span
      className="flex shrink-0 items-center justify-center text-muted-foreground"
      style={{ width: size, height: size }}
    >
      <Icon style={{ width: size * 0.68, height: size * 0.68 }} strokeWidth={1.75} />
    </span>
  )
}

export { hasBody, toolVerb } from '@aries/core/tools'

const MAX_CHARS = 20_000
const clip = (s: string) => (s.length <= MAX_CHARS ? s : `${s.slice(0, MAX_CHARS)}\n…`)

const str = (d: Json, k: string): string | undefined =>
  typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined

function Panel({
  title,
  copy,
  maxH,
  children,
}: {
  title: string
  copy?: string
  maxH: number
  children: React.ReactNode
}) {
  return (
    <div className="overflow-hidden rounded-lg border bg-secondary">
      <div className="flex h-[26px] items-center border-b pr-1.5 pl-3 select-none">
        <span className="flex-1 text-2xs font-semibold text-muted-foreground">{title}</span>
        {copy !== undefined && (
          <button
            type="button"
            aria-label={t('Copy')}
            title={t('Copy')}
            onClick={() => {
              void navigator.clipboard.writeText(copy)
              notify(t('Copied'))
            }}
            className="flex size-[22px] items-center justify-center rounded-md text-(--fg-faint) hover:bg-(--hl)"
          >
            <Copy className="size-(--icon-xs)" />
          </button>
        )}
      </div>
      <div className="scroll-thin overflow-auto" style={{ maxHeight: maxH }}>
        {children}
      </div>
    </div>
  )
}

function Code({ title, text, maxH }: { title: string; text: string; maxH: number }) {
  const s = clip(text)
  return (
    <Panel title={title} copy={s} maxH={maxH}>
      <pre className="selectable px-3 py-2 font-mono text-sm whitespace-pre-wrap break-words text-foreground">{s}</pre>
    </Panel>
  )
}

function DiffBlock({ lines }: { lines: DiffLine[] }) {
  let chars = 0
  const shown: DiffLine[] = []
  let cut = false
  for (const line of lines) {
    chars += line.text.length
    if (chars > MAX_CHARS) {
      cut = true
      break
    }
    shown.push(line)
  }
  return (
    <Panel title={t('Changes')} maxH={320}>
      <div className="selectable py-1 font-mono text-sm">
        {shown.map((line, i) => (
          <div
            key={i}
            className={cn(
              'px-3 whitespace-pre-wrap break-words',
              line.kind === 'add' && 'bg-(--ok)/12 text-(--ok)',
              line.kind === 'del' && 'bg-(--danger)/12 text-(--danger)',
              (line.kind === 'hunk' || line.kind === 'meta') && 'text-muted-foreground',
            )}
          >
            {line.text || ' '}
          </div>
        ))}
        {cut && <div className="px-3 text-muted-foreground">…</div>}
      </div>
    </Panel>
  )
}

function PathRow({ icon: Icon, path }: { icon: typeof Wrench; path: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Icon className="size-(--icon-sm) shrink-0 text-muted-foreground" />
      <span className="selectable min-w-0 flex-1 font-mono text-sm break-all text-foreground">{path}</span>
    </div>
  )
}

const Label = ({ children }: { children: React.ReactNode }) => (
  <div className="mt-0.5 text-2xs font-semibold text-muted-foreground">{children}</div>
)

function toolSubagentIds(tool: Tool): string[] {
  const raw = tool.detail.subagentIds
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const id of raw) {
    if (typeof id === 'string') {
      const trimmed = id.trim()
      if (trimmed && !ids.includes(trimmed)) ids.push(trimmed)
    }
  }
  return ids
}

function matchedToolSubagents(tool: Tool, subs: readonly Subagent[]): Subagent[] {
  const ids = toolSubagentIds(tool)
  if (!ids.length) return []
  const byId = new Map(subs.map((s) => [s.id, s]))
  const matches: Subagent[] = []
  for (const id of ids) {
    const found = byId.get(id)
    if (found) matches.push(found)
  }
  return matches
}

function SubAgentLink({ tool }: { tool: Tool }) {
  const ctx = useContext(TimelineActionsContext)
  const subs = useConversation((s) => (ctx ? s.subagents[ctx.agentId] : undefined))
  if (!ctx || ctx.readOnly || !subs?.length) return null
  const matches = matchedToolSubagents(tool, subs)
  if (!matches.length) return null
  if (matches.length === 1) {
    return (
      <button
        type="button"
        onClick={() => openSubagentView(ctx.agentId, matches[0].id)}
        className="flex h-6 items-center gap-1 self-start rounded-md px-2 text-xs text-primary hover:bg-primary/10"
      >
        {t('Open conversation')}
        <ArrowUpRight className="size-(--icon-sm)" />
      </button>
    )
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {matches.map((m) => (
        <button
          key={m.id}
          type="button"
          onClick={() => openSubagentView(ctx.agentId, m.id)}
          className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-primary hover:bg-primary/10"
        >
          {m.title}
          <ArrowUpRight className="size-(--icon-sm)" />
        </button>
      ))}
    </div>
  )
}

function ArtifactCallout({ artifact, path }: { artifact: ToolArtifact; path?: string }) {
  const ctx = useContext(TimelineActionsContext)
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-primary/25 bg-primary/[0.04] px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <Sparkles className="size-(--icon-sm) shrink-0 text-primary" />
        <span className="text-2xs font-semibold text-primary">{t('Artifact')}</span>
        {artifact.requestFeedback && (
          <span className="rounded-full bg-primary/15 px-2 py-0.5 text-2xs font-medium text-primary">
            {t('Feedback requested')}
          </span>
        )}
        <span className="flex-1" />
        {path && (
          <button
            type="button"
            onClick={() => openPageFromConversation(path) || openPathFromConversation(path)}
            className="rounded-md px-1.5 py-0.5 text-2xs font-medium text-primary hover:bg-primary/10"
          >
            {t('Open')}
          </button>
        )}
        {artifact.requestFeedback && ctx && !ctx.readOnly && ctx.focusComposer && (
          <button
            type="button"
            onClick={() => ctx.focusComposer?.()}
            className="rounded-md bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary hover:bg-primary/20"
          >
            {t('Reply')}
          </button>
        )}
      </div>
      {artifact.summary && <p className="selectable text-sm text-foreground">{artifact.summary}</p>}
    </div>
  )
}

export function ToolBody({ tool }: { tool: Tool }) {
  const agentId = useContext(TimelineActionsContext)?.agentId
  const [whole, setWhole] = useState<{ of: Tool['detail']; tool: Tool } | null>(null)
  const [failed, setFailed] = useState(false)
  const cut = isCut(tool)
  const load = () => {
    if (!cut || !agentId) return
    let gone = false
    setFailed(false)
    wholeTool(client, agentId, tool).then(
      (item) => !gone && setWhole({ of: tool.detail, tool: item }),
      () => !gone && setFailed(true),
    )
    return () => {
      gone = true
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [tool.detail, cut, agentId])
  if (!cut) return <ToolDetail tool={tool} />
  if (whole?.of === tool.detail) return <ToolDetail tool={whole.tool} />
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ToolDetail tool={withoutMark(tool)} />
      <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="tool-whole">
        {failed ? (
          <>
            <span>{t('Could not load the whole output')}</span>
            <button type="button" onClick={load} className="text-foreground hover:underline">
              {t('Try again')}
            </button>
          </>
        ) : (
          <>
            <LoaderCircle className="size-(--icon-sm) animate-spin" />
            <span>{t('Loading the whole output…')}</span>
          </>
        )}
      </div>
    </div>
  )
}

function ToolDetail({ tool }: { tool: Tool }) {
  const d = tool.detail
  const parts: React.ReactNode[] = []
  switch (tool.detailType) {
    case 'shell': {
      const cmd = str(d, 'command')
      const out = str(d, 'output')
      if (cmd) parts.push(<Code key="c" title={t('Command')} text={`$ ${cmd}`} maxH={160} />)
      if (out) parts.push(<Code key="o" title={t('Output')} text={out} maxH={320} />)
      const code = typeof d.exitCode === 'number' ? d.exitCode : 0
      if (code !== 0)
        parts.push(
          <span
            key="x"
            className="self-start rounded-md bg-(--danger)/10 px-2 py-0.5 text-2xs font-semibold text-(--danger)"
          >
            {tf('Exit code {}', code)}
          </span>,
        )
      break
    }
    case 'read': {
      const path = str(d, 'filePath')
      const content = str(d, 'content')
      if (path) parts.push(<PathRow key="p" icon={FileText} path={path} />)
      if (content) parts.push(<Code key="c" title={t('Content')} text={content} maxH={240} />)
      break
    }
    case 'write': {
      const path = str(d, 'filePath')
      const artifact = toolArtifactOf(d)
      const diffEntries = str(d, 'unifiedDiff') ? diffEntriesOf(d) : []
      const content = str(d, 'content')
      if (artifact) parts.push(<ArtifactCallout key="a" artifact={artifact} path={path} />)
      if (path) parts.push(<PathRow key="p" icon={FileText} path={path} />)
      if (diffEntries.length) parts.push(<DiffBlock key="d" lines={diffEntries} />)
      else if (content) parts.push(<Code key="c" title={t('Content')} text={content} maxH={240} />)
      break
    }
    case 'edit': {
      const path = str(d, 'filePath')
      const artifact = toolArtifactOf(d)
      if (artifact) parts.push(<ArtifactCallout key="a" artifact={artifact} path={path} />)
      if (path) parts.push(<PathRow key="p" icon={Pencil} path={path} />)
      const all = diffEntriesOf(d)
      if (all.length) parts.push(<DiffBlock key="d" lines={all} />)
      break
    }
    case 'search': {
      const q = str(d, 'query')
      if (q) parts.push(<Code key="q" title={t('Query')} text={q} maxH={80} />)
      const files = Array.isArray(d.filePaths) ? d.filePaths.filter((f): f is string => typeof f === 'string') : []
      const webs = Array.isArray(d.webResults)
        ? (d.webResults as Json[]).filter((r) => typeof r?.title === 'string' && typeof r?.url === 'string')
        : []
      if (files.length) parts.push(<Code key="r" title={t('Results')} text={files.join('\n')} maxH={200} />)
      if (webs.length)
        parts.push(
          <Label key="wl">{t('Results')}</Label>,
          <div key="w" className="flex flex-col gap-1.5">
            {webs.map((r, i) => (
              <div key={i} className="flex min-w-0 flex-col gap-px">
                <span className="truncate text-xs text-foreground">{String(r.title)}</span>
                <span className="truncate font-mono text-2xs text-muted-foreground">{String(r.url)}</span>
              </div>
            ))}
          </div>,
        )
      const content = str(d, 'content')
      if (!files.length && content) parts.push(<Code key="c" title={t('Content')} text={content} maxH={240} />)
      break
    }
    case 'fetch': {
      const url = str(d, 'url')
      const result = str(d, 'result')
      if (url) parts.push(<PathRow key="u" icon={Globe} path={url} />)
      if (result) parts.push(<Code key="r" title={t('Result')} text={result} maxH={240} />)
      break
    }
    case 'workflow': {
      const desc = str(d, 'description')
      const scriptPath = str(d, 'scriptPath')
      const out = str(d, 'output')
      if (desc)
        parts.push(
          <p key="desc" className="selectable text-base text-foreground">
            {desc}
          </p>,
        )
      if (scriptPath) parts.push(<PathRow key="sp" icon={Workflow} path={scriptPath} />)
      if (out) parts.push(<Code key="o" title={t('Output')} text={out} maxH={320} />)
      break
    }
    case 'sub_agent':
    case 'plain_text': {
      const s = str(d, 'description') ?? str(d, 'text') ?? str(d, 'title')
      if (s)
        parts.push(
          <p key="s" className="selectable text-base text-foreground">
            {s}
          </p>,
        )
      if (tool.detailType === 'sub_agent') parts.push(<SubAgentLink key="l" tool={tool} />)
      break
    }
    default: {
      for (const panel of genericToolDetailPanels(tool)) {
        parts.push(<Code key={panel.key} title={panel.title} text={panel.text} maxH={280} />)
      }
    }
  }
  if (tool.error !== undefined)
    parts.push(
      <div key="e" className="flex gap-2 rounded-lg bg-(--danger)/8 px-3 py-2">
        <CircleAlert className="mt-px size-(--icon-md) shrink-0 text-(--danger)" />
        <span className="selectable flex-1 text-xs whitespace-pre-wrap break-words text-(--danger)">{tool.error}</span>
      </div>,
    )
  return <div className="flex min-w-0 flex-col gap-2">{parts}</div>
}

export function Lines({ added, removed, className }: { added: number; removed: number; className?: string }) {
  if (added + removed === 0) return null
  return (
    <span className={cn('flex shrink-0 gap-1 font-mono text-2xs', className)}>
      {added > 0 && <span className="text-(--ok)">+{added}</span>}
      {removed > 0 && <span className="text-(--danger)">−{removed}</span>}
    </span>
  )
}

const NO_WORKERS: Agent[] = []

function NativeSubAgentCardRow({ tool }: { tool: Tool }) {
  const ctx = useContext(TimelineActionsContext)
  const subs = useConversation((s) => (ctx ? s.subagents[ctx.agentId] : undefined))
  const workers = useApp(useShallow((s) => (ctx ? supervisedWorkersOf(s.agents, ctx.agentId) : NO_WORKERS)))
  const parentProvider = useApp((s) => (ctx ? (s.agents[ctx.agentId]?.provider ?? '') : ''))
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const seqMap = useMemo(() => indexUnifiedChildren(workers, subs ?? []), [workers, subs])
  if (!ctx || ctx.readOnly || !subs?.length) return null
  const matches = matchedToolSubagents(tool, subs)
  if (!matches.length) return null

  return (
    <div className="my-0.5 flex flex-col" data-find-skip="" data-testid="native-subagent-card">
      {matches.map((sub) => {
        const running = sub.status === 'running'
        const failed = sub.status === 'failed' || tool.status === 'failed'
        const stopped = sub.status === 'canceled'
        const detail = (failed && tool.error ? tool.error : nativeSubagentSubtitle(sub)) || tool.error || ''
        const origin = nativeOrigin(sub)
        const child = nativeAsChild(ctx.agentId, sub, parentProvider, seqMap.get(`native:${sub.id}`))
        const badge = childDistinctBadge(child, parentProvider, nameFormat)
        return (
          <button
            key={sub.id}
            type="button"
            onClick={() => openSubagentView(ctx.agentId, sub.id)}
            className="group/sub -mx-2 flex h-[30px] w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-(--hl)"
          >
            <span className="flex size-4 shrink-0 items-center justify-center">
              {running ? (
                <LoaderCircle className="size-(--icon-sm) animate-spin text-primary" />
              ) : failed ? (
                <XCircle className="size-(--icon-sm) text-(--danger)" />
              ) : stopped ? (
                <CircleX className="size-(--icon-sm) text-muted-foreground/70" />
              ) : (
                <Check className="size-(--icon-sm) text-muted-foreground/70" />
              )}
            </span>
            <ChildOriginMark origin={origin} size={14} />
            <ChildDisplayTitle
              child={child}
              className={cn(
                'text-sm font-medium',
                running ? 'light-sweep-text' : failed ? 'text-foreground' : 'text-foreground/80',
              )}
            />
            <ChildOriginBadge badge={badge} />
            {detail && (
              <span
                className={cn(
                  'hidden min-w-0 flex-1 truncate text-xs sm:inline',
                  failed ? 'text-(--danger)/85' : 'text-(--fg-faint)',
                )}
                title={detail}
              >
                {detail}
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-(--fg-faint)">
              {failed && <span className="text-(--danger)">{t('Failed')}</span>}
              {stopped && <span>{t('Stopped')}</span>}
              <ChevronRight className="size-(--icon-sm) opacity-60 transition-opacity group-hover/sub:opacity-100" />
            </span>
          </button>
        )
      })}
    </div>
  )
}

const WORKFLOW_ORIGIN = { nativeKind: 'workflow' as const, badge: 'Workflow' }

function WorkflowRow({ tool, open, expandable }: { tool: Tool; open: boolean; expandable: boolean }) {
  const running = tool.status === 'running'
  const failed = isOrchToolFailed(tool)
  const stopped = tool.status === 'canceled'
  const title = str(tool.detail, 'description') || tool.summary || t('Workflow')
  const scriptPath = str(tool.detail, 'scriptPath')
  const scriptName = scriptPath ? scriptPath.split('/').pop() : undefined
  return (
    <div className="my-0.5" data-find-skip="" data-testid="workflow-row">
      <button
        type="button"
        onClick={() => expandable && toggleTool(tool.callId)}
        aria-expanded={expandable ? open : undefined}
        className={cn(
          'group/wf -mx-2 flex h-[30px] w-[calc(100%+1rem)] min-w-0 items-center gap-2 rounded-lg px-2 text-left transition-colors hover:bg-(--hl)',
          open && 'bg-(--hl)',
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          {running ? (
            <LoaderCircle className="size-(--icon-sm) animate-spin text-primary" />
          ) : failed ? (
            <XCircle className="size-(--icon-sm) text-(--danger)" />
          ) : stopped ? (
            <CircleX className="size-(--icon-sm) text-muted-foreground/70" />
          ) : (
            <Check className="size-(--icon-sm) text-muted-foreground/70" />
          )}
        </span>
        <ChildOriginMark origin={WORKFLOW_ORIGIN} size={14} />
        <span
          className={cn(
            'min-w-0 truncate text-sm font-medium',
            running ? 'light-sweep-text' : failed ? 'text-foreground' : 'text-foreground/80',
          )}
          title={title}
        >
          {title}
        </span>
        <ChildOriginBadge badge={WORKFLOW_ORIGIN.badge} />
        {scriptName && (
          <span className="hidden min-w-0 flex-1 truncate font-mono text-2xs text-(--fg-faint) sm:inline">
            {scriptName}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-(--fg-faint)">
          {failed && <span className="text-(--danger)">{t('Failed')}</span>}
          {stopped && <span>{t('Stopped')}</span>}
          {expandable && (
            <ChevronDown
              className={cn(
                'size-(--icon-sm) opacity-60 transition-transform group-hover/wf:opacity-100',
                open ? 'rotate-180' : '-rotate-90',
              )}
            />
          )}
        </span>
      </button>
      {open && expandable && (
        <div className="pt-1 pb-2 pl-[30px]">
          <ToolBody tool={tool} />
        </div>
      )}
    </div>
  )
}

function OrchestrationToolRow({ tool, open, expandable }: { tool: Tool; open: boolean; expandable: boolean }) {
  const ctx = useContext(TimelineActionsContext)
  const providers = useApp((s) => s.providers)
  const rawWorkerId = useMemo(() => orchestrationToolWorkerId(tool), [tool])
  const targetAgent = useApp((s) => (rawWorkerId ? s.agents[rawWorkerId] : undefined))
  const info = useMemo(
    () => describeOrchestrationTool(tool, providers, targetAgent, t, tf),
    [tool, providers, targetAgent],
  )
  const canOpenWorker = !!ctx && !ctx.readOnly && !!info.workerId && !!targetAgent && !targetAgent.archived
  const running = tool.status === 'running'
  const failed = isOrchToolFailed(tool)
  const stopped = tool.status === 'canceled'
  const openTarget = () => {
    if (!canOpenWorker || !info.workerId || !targetAgent) return
    if (isSupervisedWorker(targetAgent)) openWorkerView(targetAgent.parentId ?? ctx.agentId, info.workerId)
    else openAgent(info.workerId)
  }
  const primaryAction = canOpenWorker ? openTarget : expandable ? () => toggleTool(tool.callId) : undefined

  return (
    <div className="my-0.5" data-find-skip="" data-testid="orchestration-tool-card">
      <div
        className={cn(
          'group/orch flex min-h-[32px] w-full items-center gap-1.5 rounded-xl border border-border/65 bg-card/75 px-2.5 py-1 backdrop-blur-sm transition-colors hover:border-border',
          open && 'border-border bg-card/90',
        )}
      >
        <button
          type="button"
          onClick={primaryAction}
          aria-expanded={!canOpenWorker && expandable ? open : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {running ? (
              <LoaderCircle className="size-(--icon-sm) animate-spin text-primary" />
            ) : failed ? (
              <XCircle className="size-(--icon-sm) text-(--danger)" />
            ) : stopped ? (
              <CircleX className="size-(--icon-sm) text-muted-foreground/70" />
            ) : (
              <Check className="size-(--icon-sm) text-muted-foreground/70" />
            )}
          </span>
          {info.providerId ? (
            <span className="flex shrink-0 items-center">
              <Mark provider={info.providerId} size={14} />
            </span>
          ) : (
            <Users className="size-(--icon-sm) shrink-0 text-primary/80" />
          )}
          <span
            className={cn(
              'shrink-0 text-sm font-medium',
              running ? 'light-sweep-text' : failed ? 'text-foreground' : 'text-foreground/90',
            )}
          >
            {info.label}
          </span>
          {info.summary && (
            <span
              className={cn('min-w-0 flex-1 truncate text-xs', failed ? 'text-(--danger)/85' : 'text-(--fg-faint)')}
              title={info.summary}
            >
              {info.summary}
            </span>
          )}
          {canOpenWorker && (
            <ArrowUpRight className="ml-auto size-(--icon-sm) shrink-0 text-muted-foreground opacity-65 transition-opacity group-hover/orch:text-primary group-hover/orch:opacity-100" />
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1.5 text-xs text-(--fg-faint)">
          {failed && <span className="text-(--danger)">{t('Failed')}</span>}
          {stopped && <span>{t('Stopped')}</span>}
          {expandable && (
            <button
              type="button"
              aria-label={t('Details')}
              aria-expanded={open}
              onClick={() => toggleTool(tool.callId)}
              className="flex size-5 items-center justify-center rounded-md text-(--fg-faint) transition-colors hover:bg-(--hl) hover:text-foreground"
            >
              <ChevronDown className={cn('size-(--icon-sm) transition-transform', open && 'rotate-180')} />
            </button>
          )}
        </div>
      </div>
      {open && expandable && (
        <div className="mt-1 rounded-xl border border-border/50 bg-card/60 p-2.5">
          <ToolBody tool={tool} />
        </div>
      )}
    </div>
  )
}

export const ToolRow = memo(function ToolRow({ tool }: { tool: Tool }) {
  const ctx = useContext(TimelineActionsContext)
  const hasTrackedSub = useConversation((s) => {
    if (tool.detailType !== 'sub_agent' || !ctx || ctx.readOnly) return false
    const subs = s.subagents[ctx.agentId]
    if (!subs?.length) return false
    const ids = toolSubagentIds(tool)
    return ids.length > 0 && subs.some((x) => ids.includes(x.id))
  })
  const open = useTimelineUi((s) => !!s.openTools[tool.callId])
  const expandable = hasBody(tool)
  const [flash, setFlash] = useState(false)
  const was = useRef<{ id: string; running: boolean } | null>(null)
  useEffect(() => {
    const before = was.current
    was.current = { id: tool.callId, running: tool.status === 'running' }
    if (before && before.id === tool.callId && before.running && tool.status === 'completed') {
      setFlash(true)
      const timer = setTimeout(() => setFlash(false), 1100)
      return () => clearTimeout(timer)
    }
  }, [tool.callId, tool.status])
  if (hasTrackedSub) return <NativeSubAgentCardRow tool={tool} />
  if (tool.detailType === 'workflow') return <WorkflowRow tool={tool} open={open} expandable={expandable} />
  if (isOrchestrationTool(tool)) return <OrchestrationToolRow tool={tool} open={open} expandable={expandable} />
  if (tool.status === 'completed' && isAriesTodoProposeTool(tool.name)) {
    const todoId = extractProposedTodoId(tool.detail?.output)
    if (todoId) {
      const inp = (tool.detail?.input && typeof tool.detail.input === 'object' ? tool.detail.input : undefined) as
        | Json
        | undefined
      return (
        <TodoProposalCard
          todoId={todoId}
          fallbackTitle={typeof inp?.title === 'string' ? inp.title : undefined}
          fallbackSummary={
            typeof inp?.file === 'string'
              ? `${inp.file}${typeof inp.line === 'number' ? `:${inp.line}` : ''}`
              : typeof inp?.summary === 'string'
                ? inp.summary
                : undefined
          }
        />
      )
    }
  }
  const target = targetShown(tool.detailType, tool.summary)
  const isFile = ['read', 'edit', 'write'].includes(tool.detailType)
  const artifact = tool.detailType === 'write' || tool.detailType === 'edit' ? toolArtifactOf(tool.detail) : null
  const [added, removed] = tool.detailType === 'edit' || tool.detailType === 'write' ? linesOf(tool) : [0, 0]
  return (
    <div data-find-skip="">
      <div
        role="button"
        tabIndex={0}
        onClick={() => expandable && toggleTool(tool.callId)}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && expandable) {
            e.preventDefault()
            toggleTool(tool.callId)
          }
        }}
        aria-expanded={expandable ? open : undefined}
        className={cn(
          'relative -mx-2 flex min-h-[30px] w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left outline-none select-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40',
          open && 'bg-(--hl)',
        )}
      >
        <ToolGlyph kind={tool.detailType} name={tool.name} />
        <span
          className={cn(
            'pointer-events-none absolute top-[17px] left-[21px] flex size-3 items-center justify-center rounded-full border-2 border-background bg-(--ok) transition-opacity duration-400',
            flash ? 'opacity-100' : 'opacity-0',
          )}
        >
          <Check className="size-[7px] text-white" strokeWidth={4} />
        </span>
        <span className="shrink-0 text-sm text-muted-foreground">{toolVerb(tool.detailType, tool.name)}</span>
        {target && <span className="size-[3px] shrink-0 rounded-full bg-(--fg-faint)" />}
        {isFile && tool.summary ? (
          <span className="min-w-0 flex-1 truncate font-mono text-sm text-(--fg-faint)">
            <span
              role="link"
              aria-label={tool.summary.split('/').pop()}
              title={tool.summary}
              onClick={(e) => {
                e.stopPropagation()
                if (!openPageFromConversation(tool.summary)) openPathFromConversation(tool.summary)
              }}
              className="hover:text-foreground hover:underline"
            >
              {target}
            </span>
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-sm text-(--fg-faint)">{target}</span>
        )}
        {artifact?.userFacing && (
          <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-2xs font-medium text-primary">
            {artifact.requestFeedback ? t('Feedback requested') : t('Artifact')}
          </span>
        )}
        {tool.status === 'running' ? (
          <LoaderCircle className="size-(--icon-sm) shrink-0 animate-spin text-muted-foreground" />
        ) : isOrchToolFailed(tool) ? (
          <X className="size-(--icon-sm) shrink-0 text-(--fg-faint)" />
        ) : tool.status === 'canceled' ? (
          <CircleX className="size-(--icon-sm) shrink-0 text-(--fg-faint)" />
        ) : (
          <Lines added={added} removed={removed} />
        )}
        {expandable && (
          <ChevronDown
            className={cn('size-(--icon-sm) shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-180')}
          />
        )}
      </div>
      {open && expandable && (
        <div className="pt-1 pb-2 pl-[30px]">
          <ToolBody tool={tool} />
        </div>
      )}
    </div>
  )
})
