import { ArrowLeft, Bot, RefreshCw, Square, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Button } from '@/components/ui/button'
import { t, useZh } from '@/i18n'
import { type Subagent } from '@aries/core/conversation'
import { formatModelDisplay } from '@aries/core/mentions'
import { supervisedWorkersOf } from '@aries/core/model'
import {
  childDistinctBadge,
  indexUnifiedChildren,
  nativeAsChild,
  nativeOrigin,
  nativeSubagentSubtitle,
} from '@aries/core/subagents'
import { cn } from '@/lib/utils'
import { type Timeline as TimelineState, useApp } from '@/store/app'
import { useLayout } from '@/store/layout'
import { useSettings } from '@/store/settings'
import { Mark } from '../composer/marks'
import { ChildDisplayTitle, ChildOriginBadge, ChildOriginMark } from '../orchestration/ChildOrigin'
import { closeWorkerView } from '../orchestration/store'
import { StatusDot } from '../StatusDot'
import { Timeline } from '../timeline/Timeline'
import { TimelineActionsContext } from './MessageActions'
import { deleteSubagent, loadSubTimeline, stopBackground, subTimelineKey, useConversation } from './store'

const POLL_MS = 2000
const NO_SUBS: Subagent[] = []

const STATUS: Record<string, string> = {
  running: 'Working',
  completed: 'Completed',
  failed: 'Failed',
  canceled: 'Stopped',
}

export function SubagentView({
  parentId,
  id,
  embedded = false,
  active = true,
  siblingNav,
}: {
  parentId: string
  id: string
  embedded?: boolean
  active?: boolean
  siblingNav?: ReactNode
}) {
  useZh()
  const parent = useApp((s) => s.agents[parentId])
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const siblingWorkers = useApp(useShallow((s) => supervisedWorkersOf(s.agents, parentId)))
  const siblingSubs = useConversation((s) => s.subagents[parentId] ?? NO_SUBS)
  const panelActive = useLayout((s) => !embedded || (s.explorerOpen && s.right === 'workers'))
  const visible = active && panelActive
  const sub = siblingSubs.find((x) => x.id === id)
  const tlKey = subTimelineKey(parentId, id)
  const state = useConversation((s) => s.subTimelines[tlKey])
  const running = sub?.status === 'running'
  const seq = useMemo(
    () => indexUnifiedChildren(siblingWorkers, siblingSubs).get(`native:${id}`),
    [siblingWorkers, siblingSubs, id],
  )

  useEffect(() => {
    if (!visible) return
    if (!useConversation.getState().subTimelines[tlKey]) void loadSubTimeline(parentId, id)
  }, [parentId, id, tlKey, visible])

  useEffect(() => {
    if (!running || !visible) return
    let timer: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (timer || (typeof document !== 'undefined' && document.hidden)) return
      timer = setInterval(() => {
        if (!document.hidden) void loadSubTimeline(parentId, id, true)
      }, POLL_MS)
    }
    const stop = () => {
      if (!timer) return
      clearInterval(timer)
      timer = null
    }
    const onVisibility = () => {
      if (document.hidden) {
        stop()
      } else {
        void loadSubTimeline(parentId, id, true)
        start()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    start()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [parentId, id, running, visible])

  useEffect(() => {
    if (embedded) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) closeWorkerView(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [embedded])

  const timeline: TimelineState | undefined = useMemo(
    () =>
      state
        ? {
            items: state.items,
            hasOlder: false,
            loading: state.loading,
            loadingOlder: false,
            error: state.error,
          }
        : undefined,
    [state],
  )
  const actions = useMemo(() => ({ agentId: id, readOnly: true }), [id])

  const providerId = parent?.provider
  const modelDisplay = providerId ? formatModelDisplay(providerId, sub?.model || parent?.model, providers) : ''
  const detail = sub ? nativeSubagentSubtitle(sub) : ''
  const origin = nativeOrigin(sub ?? { swarm: false })
  const child = sub ? nativeAsChild(parentId, sub, providerId ?? '', seq) : undefined
  const badge = child ? childDistinctBadge(child, providerId, nameFormat) : undefined
  const statusText = STATUS[sub?.status ?? ''] ? t(STATUS[sub?.status ?? '']) : (sub?.status ?? '')
  const failedRun = sub?.status === 'failed'
  const dotStatus = running ? 'running' : failedRun ? 'failed' : sub?.status === 'completed' ? 'done' : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="subagent-view" data-embedded={embedded || undefined}>
      <div className={cn('flex h-10 shrink-0 items-center gap-1.5 border-b bg-card/30', embedded ? 'px-3' : 'px-5')}>
        {!embedded && (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-muted-foreground"
              onClick={() => closeWorkerView(true)}
              title={t('Back')}
            >
              <ArrowLeft className="size-(--icon-sm)" />
              {t('Back')}
            </Button>
            <div className="h-4 w-px bg-border" />
          </>
        )}
        <ChildOriginMark origin={origin} size={16} />
        {child ? (
          <ChildDisplayTitle child={child} className="text-sm font-semibold text-foreground" />
        ) : (
          <span className="min-w-0 truncate text-sm font-semibold text-foreground">{t('Sub-agent')}</span>
        )}
        <ChildOriginBadge badge={badge} />
        {!embedded && (modelDisplay || detail) && (
          <span
            className="hidden min-w-0 shrink truncate text-xs text-(--fg-faint) sm:inline"
            title={detail || modelDisplay}
          >
            · {detail || modelDisplay}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {!running && dotStatus && <StatusDot status={dotStatus} />}
          {siblingNav}
          {running && sub?.stopToken && (
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-xs"
              onClick={() => stopBackground(parentId, id, sub.stopToken ?? id)}
            >
              <Square className="size-2.5" />
              {t('Stop')}
            </Button>
          )}
          {!running && sub && (
            <Button
              variant="ghost"
              size="icon"
              className="size-6 text-muted-foreground hover:text-destructive"
              title={t('Remove sub-agent')}
              aria-label={t('Remove sub-agent')}
              onClick={() => {
                void deleteSubagent(parentId, id).then((ok) => {
                  if (ok) closeWorkerView()
                })
              }}
            >
              <Trash2 className="size-(--icon-sm)" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="-mr-1 size-6 text-muted-foreground hover:text-foreground"
            title={t('Refresh')}
            aria-label={t('Refresh')}
            onClick={() => void loadSubTimeline(parentId, id)}
          >
            <RefreshCw className="size-(--icon-sm)" />
          </Button>
        </span>
      </div>

      <TimelineActionsContext.Provider value={actions}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <Timeline agentId={id} timeline={timeline} running={running} readOnly />
        </div>
      </TimelineActionsContext.Provider>

      <div
        className={cn(
          'mx-auto w-full',
          embedded ? 'px-3.5 pt-2 pb-3' : 'max-w-[var(--content-width,868px)] px-6 pt-2 pb-4',
        )}
      >
        <div
          data-testid="subagent-status-bar"
          className="flex h-8 min-w-0 items-center gap-1.5 overflow-hidden rounded-lg border border-border/60 bg-muted/30 px-2.5 text-xs text-muted-foreground"
        >
          {providerId ? (
            <Mark provider={providerId} size={14} />
          ) : (
            <Bot className="size-(--icon-sm) shrink-0 text-muted-foreground" />
          )}
          {modelDisplay && (
            <>
              <span className="min-w-0 truncate font-medium text-foreground/85">{modelDisplay}</span>
              <span className="shrink-0 opacity-45">·</span>
            </>
          )}
          <span
            className={cn(
              'shrink-0',
              running && 'font-medium text-primary',
              failedRun && 'font-medium text-(--danger)',
            )}
          >
            {statusText}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <span className="text-2xs text-(--fg-faint)">{t('Read-only view')}</span>
            {!embedded && (
              <button
                type="button"
                onClick={() => closeWorkerView(true)}
                className="rounded-md px-2 py-0.5 text-xs text-muted-foreground hover:bg-background hover:text-foreground"
              >
                {t('Back to main')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
