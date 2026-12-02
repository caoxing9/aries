import {
  ArrowDown,
  Check,
  CircleDashed,
  Clock,
  ChevronDown,
  ChevronRight,
  ListTodo,
  Square,
  SquareTerminal,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { t, tf, useZh } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item, TodoLine } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { type BackgroundItem, backgroundWork, type Subagent, type WorkPiece } from '@aries/core/conversation'
import { runTime } from '@aries/core/text'
import { closeElsewhere, openSubagent, stopBackground, useConversation } from './store'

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
 * its background work are one line at the conversation's end
 * (`BackgroundWorkLine`), as T3 Code has them.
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
          {open === 'todo' && todos && (
            <TodoRows lines={todos} all={allTodos} onToggle={() => setAllTodos(!allTodos)} />
          )}
        </div>
      )}
    </div>
  )
}

/** When this window first saw each piece of background work: how long it has run, when the service does not say. */
const firstSeen = new Map<string, number>()

/** Ticks every second while shown (a running time). */
function useSecondTick(on: boolean): void {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [on])
}

/** Stops every piece of `pieces` that can be stopped. */
function stopAll(agentId: string, pieces: WorkPiece[]): void {
  for (const p of pieces) if (p.stopToken) stopBackground(agentId, p.id, p.stopToken)
}

/**
 * What the agent has going outside its turn, as T3 Code has it: one line
 * at the conversation's end (where the working line is), not a mark of its
 * own by the composer. A terminal (commands only) or a dashed circle (a
 * sub-agent among them); what runs ("Running · npm run dev", or "Running 2
 * commands and 1 sub-agent" and their names under it); how long one has
 * run; Details (each piece: its command, Open sub-agent, Stop) and Stop
 * (all of them). Gone when nothing runs.
 */
export function BackgroundWorkLine({ agent }: { agent: Agent }) {
  useZh()
  const subs = useConversation((s) => s.subagents[agent.id] ?? NO_SUBS)
  const background = useConversation((s) => s.background[agent.id] ?? NO_WORK)
  const work = useMemo(() => backgroundWork(background, subs), [background, subs])
  const [details, setDetails] = useState(false)
  const now = Date.now()
  for (const p of work?.pieces ?? []) if (!firstSeen.has(p.id)) firstSeen.set(p.id, now)
  const only = work?.pieces.length === 1 ? work.pieces[0] : undefined
  useSecondTick(!!only)
  if (!work) return null
  const commandsOnly = work.pieces.every((p) => p.kind === 'command')
  const schedulesOnly = work.pieces.every((p) => p.kind === 'schedule')
  const Icon = commandsOnly ? SquareTerminal : schedulesOnly ? Clock : CircleDashed
  const stoppable = work.pieces.some((p) => p.stopToken)
  const fallbackKind = (kind: WorkPiece['kind']) =>
    kind === 'schedule' ? t('Schedule') : kind === 'command' ? t('Command') : t('Sub-agent')
  const under = only ? only.detail : work.pieces.map((p) => p.label || fallbackKind(p.kind)).join(t(', '))
  const secs = only ? Math.max(1, Math.floor((now - (firstSeen.get(only.id) ?? now)) / 1000)) : 0
  const link =
    'shrink-0 rounded-md px-1.5 py-0.5 text-[12px] text-muted-foreground outline-none hover:bg-(--hl) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40'
  return (
    <div className="px-6 pt-1 pb-1" data-find-skip="" data-testid="background-work">
      <div className="flex min-h-[26px] items-center gap-2">
        <Icon className="size-[15px] shrink-0 text-muted-foreground" />
        <span
          className={cn(
            'min-w-0 truncate text-[13px] text-foreground/85',
            only?.command && only.label === only.command && 'font-mono text-[12px]',
          )}
          title={work.title}
        >
          {work.title}
        </span>
        <span className="flex-1" />
        {only && <span className="shrink-0 text-[12px] text-(--fg-faint) tabular-nums">{runTime(secs)}</span>}
        <button type="button" className={link} onClick={() => setDetails(true)}>
          {t('Details')}
        </button>
        {stoppable && (
          <button type="button" className={link} onClick={() => stopAll(agent.id, work.pieces)}>
            {t('Stop')}
          </button>
        )}
      </div>
      {under && <div className="truncate pl-[23px] text-[12px] text-(--fg-faint)">{under}</div>}
      <Dialog open={details} onOpenChange={setDetails}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{t('Background work')}</DialogTitle>
            <DialogDescription className="sr-only">{work.title}</DialogDescription>
          </DialogHeader>
          <div className="scroll-thin flex max-h-[60vh] flex-col gap-5 overflow-y-auto">
            {work.pieces.map((p) => (
              <section key={p.id} className="flex flex-col gap-2">
                <div className="flex items-baseline gap-3">
                  <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium">
                    {p.label && p.label !== p.command ? p.label : fallbackKind(p.kind)}
                  </h3>
                  <span className="shrink-0 text-[12px] text-muted-foreground">
                    {p.kind === 'schedule' ? t('Scheduled') : t('Running')}
                  </span>
                </div>
                {p.command && (
                  <pre className="selectable rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12px] whitespace-pre-wrap break-words">
                    {p.command}
                  </pre>
                )}
                {p.detail && <span className="text-[12px] text-muted-foreground">{p.detail}</span>}
                <div className="flex gap-2">
                  {p.kind === 'subagent' && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setDetails(false)
                        openSubagent(agent.id, p.id)
                      }}
                    >
                      {t('Open sub-agent')}
                    </Button>
                  )}
                  {p.stopToken && (
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={`${t('Stop')} ${p.label}`}
                      onClick={() => stopBackground(agent.id, p.id, p.stopToken!)}
                    >
                      {t('Stop')}
                    </Button>
                  )}
                </div>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

const NO_SUBS: Subagent[] = []
const NO_WORK: BackgroundItem[] = []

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
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[12px]',
                l.doing ? 'font-semibold text-foreground' : 'text-muted-foreground',
              )}
            >
              {l.text}
            </span>
          </div>
        )
      })}
      {label && (
        <button
          type="button"
          onClick={onToggle}
          className="flex h-[26px] items-center rounded-lg px-2 text-left text-[12px] text-(--fg-faint) hover:bg-(--hl)"
        >
          {label}
        </button>
      )}
    </div>
  )
}

function TrackTab({
  open,
  onClick,
  shrink,
  children,
}: {
  open: boolean
  onClick: () => void
  shrink?: boolean
  children: React.ReactNode
}) {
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
      {open ? (
        <ChevronDown className="size-[13px] shrink-0 text-(--fg-faint)" />
      ) : (
        <ChevronRight className="size-[13px] shrink-0 text-(--fg-faint)" />
      )}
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
        description={tf(
          "Claude Code's background session {} stops: what it is doing there ends. Its conversation is kept, and goes on here",
          short,
        )}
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
