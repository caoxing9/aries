import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownRight,
  ImageIcon,
  ListTodo,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Square,
  SquareTerminal,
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
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t, tf } from '@/i18n'
import { type Agent, isRunning } from '@/lib/model'
import type { Item, TodoLine } from '@/lib/timeline'
import { useTimelineUi } from '../timeline/store'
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

/** The tasks a folded todo list shows, as Claude Code's: so many at most, the rest one line. */
const TODO_SHOWN = 3

type Part = 'todo' | 'subagents' | 'background'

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
 * The agent's todo list, its sub-agents and its background work, as one
 * line over the composer (the NSH app's `tracks`): a part for each there is
 * ("Tasks · 3/7 done", "Sub-agents 2 · 1 running", "Background task 1"). A
 * press on a part opens its list under the line, one at a time.
 */
export function WorkTracks({ agent }: { agent: Agent }) {
  const subs = useConversation((s) => s.subagents[agent.id])
  const work = useConversation((s) => s.background[agent.id])
  const todos = useApp((s) => latestTodos(s.timelines[agent.id]?.items))
  const shownByMenu = useTimelineUi((s) => !!s.subagentsShown[agent.id])
  const [chosen, setChosen] = useState<Part | null | undefined>(undefined)
  const [allTodos, setAllTodos] = useState(false)
  const list = sortSubagents(subs ?? [])
  const running = list.filter((s) => s.status === 'running').length
  const parts: Part[] = []
  // While the agent works, the conversation shows the list itself, ticked off in place: here once the turn is over and some are left.
  if (!isRunning(agent) && todos?.length && !todos.every((l) => l.done)) parts.push('todo')
  // Over the composer while one runs; once all have ended, the agent's menu lists them again.
  if (list.length > 0 && (running > 0 || shownByMenu)) parts.push('subagents')
  if (work?.length) parts.push('background')
  if (!parts.length) return null
  const want = chosen === undefined ? (running > 0 ? 'subagents' : null) : chosen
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
        {parts.includes('subagents') && (
          <TrackTab open={open === 'subagents'} onClick={() => toggle('subagents')}>
            <StatusDot status={running ? 'running' : 'done'} />
            <span className="font-medium text-foreground/80">{tf('Sub-agents {}', list.length)}</span>
            {running > 0 && <span className="text-muted-foreground">{tf('· {} running', running)}</span>}
          </TrackTab>
        )}
        {parts.includes('background') && work && (
          <TrackTab open={open === 'background'} onClick={() => toggle('background')}>
            <StatusDot status="running" />
            <span className="font-medium text-foreground/80">
              {t('Background task')} {work.length}
            </span>
          </TrackTab>
        )}
      </div>
      {open && (
        <div className="scroll-thin mt-0.5 max-h-[120px] overflow-y-auto rounded-xl border bg-card p-1 shadow-sm">
          {open === 'todo' && todos && <TodoRows lines={todos} all={allTodos} onToggle={() => setAllTodos(!allTodos)} />}
          {open === 'subagents' &&
            list.map((s) => (
              <div key={s.id} className="flex items-center">
                <button
                  type="button"
                  onClick={() => openSubagent(agent.id, s.id)}
                  className="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left hover:bg-(--hl)"
                >
                  <StatusDot status={s.status === 'running' ? 'running' : s.status === 'failed' ? 'failed' : s.status === 'completed' ? 'done' : ''} />
                  <span className="min-w-0 shrink truncate text-[14px]">{s.title}</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{s.subtitle}</span>
                </button>
                {s.stopToken && s.status === 'running' && (
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="mr-1"
                    title={t('Stop')}
                    aria-label={`${t('Stop')} ${s.title}`}
                    onClick={() => stopBackground(agent.id, s.id, s.stopToken ?? s.id)}
                  >
                    <X className="size-3.5" />
                  </Button>
                )}
              </div>
            ))}
          {open === 'background' &&
            work?.map((w) => (
              <div key={w.id} className="flex h-[30px] items-center gap-2 px-2">
                <StatusDot status="running" />
                <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">{w.label || t('Background task')}</span>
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
        </div>
      )}
    </div>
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
