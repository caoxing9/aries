import { ArrowDown, Bot, ChevronDown, ChevronRight, SquareTerminal, X } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Agent } from '@/lib/model'
import { cn } from '@/lib/utils'
import { StatusDot } from '../StatusDot'
import { sortSubagents } from './lib'
import { openSubagent, stopBackground, useConversation } from './store'

/** The sub-agents and background work of an agent, as a line over the composer; a part opens to its list. */
export function WorkTracks({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id])
  const work = useConversation((s) => s.background[agent.id])
  const [chosen, setChosen] = useState<'subagents' | 'background' | null | undefined>(undefined)
  const list = sortSubagents(subs ?? [])
  const running = list.filter((s) => s.status === 'running').length
  // Over the composer while one runs (or while its list is open); once all
  // have ended the sub-agent rows in the conversation lead to them.
  const showSubs = list.length > 0 && (running > 0 || chosen === 'subagents')
  const showWork = !!work?.length
  if (!showSubs && !showWork) return null
  const open = chosen === undefined ? (running > 0 ? 'subagents' : null) : chosen
  const toggle = (part: 'subagents' | 'background') => setChosen(open === part ? null : part)
  return (
    <div className="mb-1.5" data-testid="work-tracks">
      <div className="flex h-7 items-center gap-1 px-1">
        {showSubs && (
          <TrackTab open={open === 'subagents'} onClick={() => toggle('subagents')}>
            <StatusDot status={running ? 'running' : 'done'} />
            <span className="font-medium text-foreground/80">Sub-agents {list.length}</span>
            {running > 0 && <span className="text-muted-foreground">· {running} running</span>}
          </TrackTab>
        )}
        {showWork && (
          <TrackTab open={open === 'background'} onClick={() => toggle('background')}>
            <StatusDot status="running" />
            <span className="font-medium text-foreground/80">
              Background {work.length === 1 ? 'task' : 'tasks'} {work.length}
            </span>
          </TrackTab>
        )}
      </div>
      {open === 'subagents' && showSubs && (
        <div className="scroll-thin mt-0.5 max-h-48 overflow-y-auto rounded-xl border bg-card p-1 shadow-xs">
          {list.map((s) => (
            <div key={s.id} className="group flex items-center">
              <button
                type="button"
                onClick={() => openSubagent(agent.id, s.id)}
                className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left hover:bg-accent/60"
                title="Open its conversation"
              >
                <StatusDot status={s.status === 'running' ? 'running' : s.status === 'failed' ? 'failed' : s.status === 'completed' ? 'done' : ''} />
                <Bot className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 shrink truncate text-[13px]">{s.title}</span>
                {s.subtitle && s.subtitle !== s.title && (
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{s.subtitle}</span>
                )}
                <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" />
              </button>
              {s.stopToken && s.status === 'running' && (
                <Button variant="ghost"
                  size="icon-xs"
                  className="mr-1"
                  title="Stop"
                  aria-label={`Stop ${s.title}`}
                  onClick={() => stopBackground(agent.id, s.id, s.stopToken ?? s.id)}
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {open === 'background' && showWork && (
        <div className="scroll-thin mt-0.5 max-h-48 overflow-y-auto rounded-xl border bg-card p-1 shadow-xs">
          {work.map((w) => (
            <div key={w.id} className="flex h-8 items-center gap-2 rounded-md px-2">
              <StatusDot status="running" />
              <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground/85">{w.label || 'Background task'}</span>
              {w.stopToken && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[12px]"
                  aria-label={`Stop ${w.label || 'background task'}`}
                  onClick={() => stopBackground(agent.id, w.id, w.stopToken ?? w.id)}
                >
                  Stop
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function TrackTab({ open, onClick, children }: { open: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        'flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40',
        open && 'bg-accent',
      )}
    >
      {children}
      {open ? <ChevronDown className="size-3 text-muted-foreground" /> : <ChevronRight className="size-3 text-muted-foreground" />}
    </button>
  )
}

/** To the end of the conversation: shown while it is more than a screen from there. */
export function JumpToEnd({ shown, onClick }: { shown: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Jump to the end"
      title="Jump to the end"
      className={cn(
        'absolute -top-12 left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border bg-popover text-muted-foreground shadow-md transition-all',
        'hover:text-foreground',
        shown ? 'pointer-events-auto translate-y-0 opacity-100' : 'pointer-events-none translate-y-1 opacity-0',
      )}
    >
      <ArrowDown className="size-4" />
    </button>
  )
}
