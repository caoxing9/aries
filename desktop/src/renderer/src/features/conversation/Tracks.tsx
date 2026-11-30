import {
  ArrowDown,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownRight,
  ImageIcon,
  Paperclip,
  Pause,
  Pencil,
  Play,
  SquareTerminal,
  TerminalSquare,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { type Agent, isRunning } from '@/lib/model'
import { cn } from '@/lib/utils'
import { type SendBehavior, useSettings } from '@/store/settings'
import { setDraft, useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { type Queued, sortSubagents } from './lib'
import {
  closeElsewhere,
  editQueued,
  holdQueue,
  openSubagent,
  removeFromQueue,
  setSendNextAs,
  steerNow,
  stopBackground,
  useConversation,
} from './store'

const NO_QUEUE: Queued[] = []

/** The messages waiting for the turn to end: each to edit, send now, or take back. */
export function QueueTrack({ agent }: { agent: Agent }) {
  const queue = useConversation((s) => s.queues[agent.id] ?? NO_QUEUE)
  const held = useConversation((s) => !!s.held[agent.id])
  const draft = useApp((s) => s.drafts[agent.id] ?? '')
  const [open, setOpen] = useState(false)
  if (queue.length === 0) return null
  const many = queue.length > 1
  const shown = many && !open ? queue.slice(0, 1) : queue
  const running = isRunning(agent)
  return (
    <div className="mb-2 rounded-xl border bg-card/80 px-1.5 py-1 shadow-xs" data-testid="queue">
      <div className="flex h-7 items-center gap-2 px-1.5 text-[12px] text-muted-foreground">
        <Clock className="size-3.5 text-primary" />
        <span className="min-w-0 flex-1 truncate">
          {held
            ? 'Queued · paused — they wait until you send or resume'
            : many
              ? `Queued · ${queue.length}, sent one by one as each turn ends`
              : 'Queued · sent when this turn ends'}
        </span>
        {held ? (
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[12px]" onClick={() => holdQueue(agent.id, false)}>
            <Play className="size-3" />
            Resume
          </Button>
        ) : (
          running && (
            <Button variant="ghost" size="icon-xs" title="Pause the queue" aria-label="Pause the queue" onClick={() => holdQueue(agent.id, true)}>
              <Pause className="size-3" />
            </Button>
          )
        )}
        {many && (
          <Button variant="ghost" size="icon-xs" title={open ? 'Show less' : 'Show all'} aria-label={open ? 'Show less' : 'Show all'} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
          </Button>
        )}
      </div>
      {shown.map((q, i) => (
        <div key={q.id} className="group flex min-h-8 items-center gap-2 rounded-lg px-1.5 hover:bg-accent/50">
          <span className="w-4 shrink-0 text-center text-[11px] text-muted-foreground tabular-nums">{i + 1}</span>
          <span className="min-w-0 flex-1 truncate text-[13px]">{q.text || q.images.map((x) => x.name).join(', ')}</span>
          {q.images.length > 0 && (
            <span className="flex items-center gap-0.5 text-[11.5px] text-muted-foreground">
              <ImageIcon className="size-3" />
              {q.images.length}
            </span>
          )}
          {q.attachments.length > 0 && (
            <span className="flex items-center gap-0.5 text-[11.5px] text-muted-foreground">
              <Paperclip className="size-3" />
              {q.attachments.length}
            </span>
          )}
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            {running && (
              <Button variant="ghost" size="icon-xs" title="Send now, into this turn" aria-label="Send now" onClick={() => steerNow(agent.id, q.id)}>
                <CornerDownRight className="size-3.5" />
              </Button>
            )}
            <Button variant="ghost"
              size="icon-xs"
              title="Edit"
              aria-label="Edit queued message"
              onClick={() => {
                const item = editQueued(agent.id, q.id)
                if (item) setDraft(agent.id, draft.trim() ? `${draft.trimEnd()}\n\n${item.text}` : item.text)
              }}
            >
              <Pencil className="size-3.5" />
            </Button>
            <Button variant="ghost" size="icon-xs" title="Remove" aria-label="Remove queued message" onClick={() => removeFromQueue(agent.id, q.id)}>
              <X className="size-3.5" />
            </Button>
          </div>
        </div>
      ))}
    </div>
  )
}

const WORDS: Record<SendBehavior, [string, string]> = {
  steer: ['Steer', 'Into this turn, now'],
  interrupt: ['Interrupt', 'Stop this turn and send'],
  queue: ['Queue', 'After this turn ends'],
}

/** While the agent works and something is typed: how it goes, this once (the setting's way checked). */
export function SendAs({ onSend }: { onSend: () => void }) {
  const setting = useSettings((s) => s.sendBehavior)
  const next = useConversation((s) => s.sendNextAs)
  const now = next ?? setting
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-7 items-center gap-0.5 rounded-full pr-1.5 pl-2.5 text-[12px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground data-[state=open]:bg-accent"
          title="How this message goes while the agent works (⇧⌘↵ sends it the other way)"
        >
          {WORDS[now][0]}
          <ChevronUp className="size-3 opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="min-w-60">
        <DropdownMenuLabel>Send while working</DropdownMenuLabel>
        {(Object.keys(WORDS) as SendBehavior[]).map((b) => (
          <DropdownMenuItem
            key={b}
            onSelect={() => {
              setSendNextAs(b)
              onSend()
            }}
            className="items-start"
          >
            <div className="flex min-w-0 flex-1 flex-col">
              <span>
                {WORDS[b][0]}
                {b === setting && <span className="ml-1.5 text-[11px] text-muted-foreground">default</span>}
              </span>
              <span className="text-[11.5px] text-muted-foreground">{WORDS[b][1]}</span>
            </div>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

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

/**
 * Over the composer of a conversation whose Claude Code session runs in
 * the background on this Mac: messages from here fail while it does, so
 * it is said before one is sent, with a way to close it there.
 */
export function ElsewhereBar({ agent }: { agent: Agent }) {
  const elsewhere = useConversation((s) => !!agent.sessionId && s.elsewhere.includes(agent.sessionId))
  const [closing, setClosing] = useState(false)
  if (!elsewhere || !agent.sessionId || isRunning(agent)) return null
  const session = agent.sessionId
  return (
    <div className="mb-2 flex items-center gap-3 rounded-xl border bg-card px-3 py-2 shadow-xs" data-testid="elsewhere">
      <TerminalSquare className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">
        Open in a Claude Code background session ({session.slice(0, 8)}): messages sent here fail until it is closed there.
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={closing}
        onClick={() => {
          setClosing(true)
          void closeElsewhere(session).finally(() => setClosing(false))
        }}
      >
        Close it there
      </Button>
    </div>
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
