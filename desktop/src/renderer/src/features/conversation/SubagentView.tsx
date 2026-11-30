import { ArrowLeft, Bot, RefreshCw, X } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import type { Timeline as TimelineState } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { Timeline } from '../timeline/Timeline'
import { TimelineActionsContext } from './MessageActions'
import { closeSubagent, loadSubTimeline, stopBackground, useConversation } from './store'

/** How often a running sub-agent's conversation is read again (the service does not stream it). */
const POLL_MS = 2000

const STATUS: Record<string, string> = {
  running: 'Working',
  completed: 'Done',
  failed: 'Failed',
  canceled: 'Stopped',
}

/** A sub-agent's conversation, read-only, in place of its parent's; Esc or Back returns. */
export function SubagentView({ parentId, id }: { parentId: string; id: string }) {
  const sub = useConversation((s) => s.subagents[parentId]?.find((x) => x.id === id))
  const state = useConversation((s) => s.subTimelines[id])
  const running = sub?.status === 'running'

  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => void loadSubTimeline(parentId, id, true), POLL_MS)
    return () => clearInterval(timer)
  }, [parentId, id, running])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) closeSubagent()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const timeline: TimelineState | undefined = state && {
    items: state.items,
    hasOlder: false,
    loading: state.loading,
    loadingOlder: false,
    error: state.error,
  }
  const actions = useMemo(() => ({ agentId: id, readOnly: true }), [id])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="subagent-view">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={closeSubagent} title="Back to the conversation (Esc)">
          <ArrowLeft />
          Back
        </Button>
        <div className="mx-1 h-4 w-px bg-border" />
        <Bot className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-[13.5px] font-medium">{sub?.title ?? 'Sub-agent'}</span>
        {sub?.subtitle && sub.subtitle !== sub.title && (
          <span className="min-w-0 truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{sub.subtitle}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground">
          <StatusDot status={running ? 'running' : sub?.status === 'failed' ? 'failed' : sub?.status === 'completed' ? 'done' : ''} />
          {STATUS[sub?.status ?? ''] ?? ''}
        </span>
        {running && sub?.stopToken && (
          <Button size="sm" variant="outline" onClick={() => stopBackground(parentId, id, sub.stopToken ?? id)}>
            <X />
            Stop
          </Button>
        )}
        <Button variant="ghost"
          size="icon"
          className="text-muted-foreground"
          title="Read it again"
          aria-label="Refresh"
          onClick={() => void loadSubTimeline(parentId, id)}
        >
          <RefreshCw className="size-3.5" />
        </Button>
      </div>
      <TimelineActionsContext.Provider value={actions}>
        <Timeline agentId={id} timeline={timeline} running={running} readOnly />
      </TimelineActionsContext.Provider>
      <div className="shrink-0 border-t bg-muted/30 py-2 text-center text-[12px] text-muted-foreground">
        A sub-agent's conversation, read-only. It reports to its parent when it is done.
      </div>
    </div>
  )
}
