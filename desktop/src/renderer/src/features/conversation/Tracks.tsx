import {
  ArrowDown,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ListTodo,
  Square,
  SquareTerminal,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@sophon/core/model'
import type { Item, TodoLine } from '@sophon/core/timeline'
import { useTimelineUi } from '../timeline/store'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { StatusDot } from '../StatusDot'
import { sortSubagents } from '@sophon/core/conversation'
import {
  closeElsewhere,
  openSubagent,
  stopBackground,
  useConversation,
} from './store'

const TODO_SHOWN = 3

type Part = 'todo'

/** The latest task list in the conversation. */
function latestTodos(items: Item[] | undefined): TodoLine[] | null {
  if (!items) return null
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'todo') return it.lines
  }
  return null
}

/**
 * The agent's todo list over the composer, once a turn has ended with some
 * of it left ("Tasks · 3/7 done"); pressed, the list. Its sub-agents and
 * its background work are small marks under the composer, by the context
 * (`SubagentsChip`, `BackgroundChip`), as Claude's has no line for them.
 */
export function WorkTracks({ agent }: { agent: Agent }) {
  const todos = useApp((s) => latestTodos(s.timelines[agent.id]?.items))
  const [chosen, setChosen] = useState<Part | null | undefined>(undefined)
  const [allTodos, setAllTodos] = useState(false)
  const parts: Part[] = []
  // While the agent works, the conversation shows the list itself, ticked off in place: here once the turn is over and some are left.
  if (!isRunning(agent) && todos?.length && !todos.every((l) => l.done)) parts.push('todo')
  if (!parts.length) return null
  const want = chosen === undefined ? null : chosen
  const open = want && parts.includes(want) ? want : null
  const toggle = (part: Part) => setChosen(open === part ? null : part)
  return (
    <div className="mb-1" data-testid="work-tracks">
      <div className="flex h-7 min-w-0 items-center gap-1 px-1">
        {parts.includes('todo') && todos && (
          <TrackTab open={open === 'todo'} onClick={() => toggle('todo')} shrink>
            <ListTodo className="size-3.5 shrink-0 text-primary" />
            <span className="shrink-0 font-medium text-foreground/80">
              {tf('Tasks · {}/{} done', todos.filter((l) => l.done).length, todos.length)}
            </span>
            <span className="min-w-0 shrink truncate text-(--fg-faint)">
              {todos.find((l) => l.doing)?.doing ?? todos.find((l) => !l.done)?.text ?? ''}
            </span>
          </TrackTab>
        )}
      </div>
      {open && (
        <div className="scroll-thin mt-0.5 max-h-[120px] overflow-y-auto rounded-xl border bg-card p-1 shadow-sm">
          {open === 'todo' && todos && <TodoRows lines={todos} all={allTodos} onToggle={() => setAllTodos(!allTodos)} />}
        </div>
      )}
    </div>
  )
}

/**
 * The agent's sub-agents as a small mark under the composer, by the context:
 * while one runs (or the agent's menu asked for them), a robot and how many
 * run; pressed, the list: each opens its own conversation, a running one
 * has Stop. In the conversation itself each is the call that started it.
 */
export function SubagentsChip({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id])
  const shownByMenu = useTimelineUi((s) => !!s.subagentsShown[agent.id])
  const list = sortSubagents(subs ?? [])
  const running = list.filter((s) => s.status === 'running').length
  if (!list.length || !(running > 0 || shownByMenu)) return null
  const label = running > 0 ? tf('Sub-agents {}', list.length) + ' ' + tf('· {} running', running) : tf('Sub-agents {}', list.length)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          data-testid="subagents-chip"
          className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-muted-foreground hover:bg-accent/70 hover:text-foreground data-[state=open]:bg-accent/70"
        >
          <Bot className="size-3.5" />
          <span className="font-mono text-[12px]">{running > 0 ? `${running}/${list.length}` : list.length}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="max-h-[320px] w-96 overflow-y-auto">
        <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{label}</DropdownMenuLabel>
        {list.map((s) => (
          <DropdownMenuItem key={s.id} onSelect={() => openSubagent(agent.id, s.id)} className="gap-2">
            <StatusDot status={s.status === 'running' ? 'running' : s.status === 'failed' ? 'failed' : s.status === 'completed' ? 'done' : ''} />
            <span className="min-w-0 shrink truncate text-[13px]">{s.title}</span>
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">{s.subtitle}</span>
            {s.stopToken && s.status === 'running' && (
              <Button
                variant="ghost"
                size="icon-xs"
                title={t('Stop')}
                aria-label={`${t('Stop')} ${s.title}`}
                onClick={(e) => {
                  e.stopPropagation()
                  stopBackground(agent.id, s.id, s.stopToken ?? s.id)
                }}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * The agent's background work (a dev server, a long build) as a small mark
 * under the composer, by the context, not a line of its own over it:
 * a terminal glyph and how many; pressed, the list, each with Stop.
 */
export function BackgroundChip({ agent }: { agent: Agent }) {
  const work = useConversation((s) => s.background[agent.id])
  if (!work?.length) return null
  const label = tf('{} background tasks', work.length)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          data-testid="background-chip"
          className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-muted-foreground hover:bg-accent/70 hover:text-foreground data-[state=open]:bg-accent/70"
        >
          <SquareTerminal className="size-3.5" />
          <span className="font-mono text-[12px]">{work.length}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-80">
        <DropdownMenuLabel className="text-[12px] font-medium text-muted-foreground">{t('Background task')}</DropdownMenuLabel>
        {work.map((w) => (
          <div key={w.id} className="flex h-8 items-center gap-2 rounded-lg px-2.5">
            <StatusDot status="running" />
            <span className="min-w-0 flex-1 truncate text-[12.5px]" title={w.label}>{w.label || t('Background task')}</span>
            {w.stopToken && (
              <Button
                variant="ghost"
                size="icon-xs"
                title={t('Stop')}
                aria-label={`${t('Stop')} ${w.label || t('Background task')}`}
                onClick={() => stopBackground(agent.id, w.id, w.stopToken ?? w.id)}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A todo list as Claude Code shows it: three at most when folded (under way first, then to do, then done), the rest one line. */
function TodoRows({ lines, all, onToggle }: { lines: TodoLine[]; all: boolean; onToggle: () => void }) {
  const idx = lines.map((_, i) => i)
  const rank = [
    ...idx.filter((i) => lines[i].doing),
    ...idx.filter((i) => !lines[i].done && !lines[i].doing),
    ...idx.filter((i) => lines[i].done),
  ]
  const shown = all || lines.length <= TODO_SHOWN ? idx : rank.slice(0, TODO_SHOWN).sort((a, b) => a - b)
  const rest = rank.filter((i) => !shown.includes(i))
  let label = ''
  if (rest.length) {
    const said = (
      [
        [rest.filter((i) => lines[i].doing).length, '{} in progress'],
        [rest.filter((i) => !lines[i].done && !lines[i].doing).length, '{} pending'],
        [rest.filter((i) => lines[i].done).length, '{} completed'],
      ] as [number, string][]
    )
      .filter(([n]) => n > 0)
      .map(([n, key]) => tf(key, n))
    label = `… +${said.join(t(', '))}`
  } else if (all && lines.length > TODO_SHOWN) label = t('Show less')
  return (
    <div className="flex flex-col gap-0.5">
      {shown.map((i) => {
        const l = lines[i]
        return (
          <div key={i} className="flex h-[26px] items-center gap-2 px-2">
            {l.done ? (
              <Check className="size-[13px] shrink-0 text-(--dot-ok)" />
            ) : (
              <Square className={cn('size-[13px] shrink-0', l.doing ? 'text-primary' : 'text-(--fg-faint)')} />
            )}
            <span className={cn('min-w-0 flex-1 truncate text-[12px]', l.doing ? 'font-semibold text-foreground' : 'text-muted-foreground')}>{l.text}</span>
          </div>
        )
      })}
      {label && (
        <button type="button" onClick={onToggle} className="flex h-[26px] items-center rounded-lg px-2 text-left text-[12px] text-(--fg-faint) hover:bg-(--hl)">
          {label}
        </button>
      )}
    </div>
  )
}

function TrackTab({ open, onClick, shrink, children }: { open: boolean; onClick: () => void; shrink?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        'flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2 text-[12px] outline-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40',
        shrink ? 'shrink' : 'shrink-0',
        open && 'bg-(--hl)',
      )}
    >
      {children}
      {open ? <ChevronDown className="size-[13px] shrink-0 text-(--fg-faint)" /> : <ChevronRight className="size-[13px] shrink-0 text-(--fg-faint)" />}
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
  const [asking, setAsking] = useState(false)
  if (!elsewhere || !agent.sessionId || isRunning(agent)) return null
  const session = agent.sessionId
  const short = session.slice(0, 8)
  return (
    <div className="mb-2 flex items-center gap-3 rounded-xl border bg-card px-3 py-2 shadow-sm" data-testid="elsewhere">
      <SquareTerminal className="size-[15px] shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-[12px] text-muted-foreground">
        {tf('Open in a Claude Code background session ({}): messages sent here fail until it is closed there', short)}
      </span>
      <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
        {t('Close it there')}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('Close it there?')}
        description={tf("Claude Code's background session {} stops: what it is doing there ends. Its conversation is kept, and goes on here", short)}
        confirm={t('Close it')}
        cancel={t('Cancel')}
        destructive
        onConfirm={() => void closeElsewhere(session)}
      />
    </div>
  )
}

/** To the end of the conversation, as Claude's: one disc, centred just above the composer, whenever the list is more than a screen from its end. */
export function JumpToEnd({ shown, onClick }: { shown: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t('Go to the end')}
      title={t('Go to the end')}
      className={cn(
        'group/jump absolute -top-12 left-1/2 z-10 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border bg-background shadow-md transition-opacity hover:bg-secondary active:opacity-75',
        shown ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
      )}
    >
      <ArrowDown className="size-4 text-muted-foreground group-hover/jump:text-foreground" />
    </button>
  )
}
