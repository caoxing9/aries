import { ArrowDown, CircleDashed, Clock, SquareTerminal } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { type BackgroundItem, backgroundWork, type Subagent, type WorkPiece } from '@aries/core/conversation'
import { type Agent, isRunning } from '@aries/core/model'
import { runTime } from '@aries/core/text'
import { cn } from '@/lib/utils'
import { subscribeTick } from '../orchestration/activity'
import { closeElsewhere, stopBackground, useConversation } from './store'

const NO_SUBS: Subagent[] = []
const NO_WORK: BackgroundItem[] = []

const firstSeen = new Map<string, number>()
const MAX_FIRST_SEEN = 200

function recordFirstSeen(key: string, now: number): number {
  const existing = firstSeen.get(key)
  if (existing !== undefined) return existing
  firstSeen.set(key, now)
  if (firstSeen.size > MAX_FIRST_SEEN) {
    const oldest = firstSeen.keys().next().value
    if (oldest !== undefined) firstSeen.delete(oldest)
  }
  return now
}

function useSecondTick(on: boolean): void {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!on) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [on])
}

function stopAll(agentId: string, pieces: WorkPiece[]): void {
  for (const p of pieces) if (p.stopToken) stopBackground(agentId, p.id, p.stopToken)
}

export function BackgroundWorkLine({ agent }: { agent: Agent }) {
  useZh()
  const background = useConversation((s) => s.background[agent.id] ?? NO_WORK)
  const work = useMemo(() => backgroundWork(background, NO_SUBS), [background])
  const [details, setDetails] = useState(false)
  const now = Date.now()
  for (const p of work?.pieces ?? []) recordFirstSeen(p.id, now)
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
    <div className="flex flex-col gap-2 px-6 pt-1 pb-2" data-find-skip="" data-testid="background-work">
      <div>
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
                  {p.stopToken && (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`${t('Stop')} ${p.label}`}
                        onClick={() => stopBackground(agent.id, p.id, p.stopToken!)}
                      >
                        {t('Stop')}
                      </Button>
                    </div>
                  )}
                </section>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}

export function ElsewhereBar({ agent }: { agent: Agent }) {
  const elsewhere = useConversation((s) => !!agent.sessionId && s.elsewhere.includes(agent.sessionId))
  const [asking, setAsking] = useState(false)
  if (!elsewhere || !agent.sessionId || isRunning(agent)) return null
  const session = agent.sessionId
  const short = session.slice(0, 8)
  return (
    <div className="flex items-center gap-3 border-b border-border/75 bg-card px-3 py-2" data-testid="elsewhere">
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
