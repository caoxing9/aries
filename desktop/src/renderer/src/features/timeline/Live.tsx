import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import {
  isBottomTurnDuration,
  lastTurnStart,
  liveTurnKey,
  resolveLiveTurnStart,
  type TurnDurationPlacement,
  turnHumanStartedAt,
  turnStartedAt,
} from '@aries/core/fold'
import type { Agent } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { runTime } from '@aries/core/text'
import { nowDoing } from '@aries/core/tools'
import { subscribeTick } from '../orchestration/activity'
import { WorkingMark } from '../shell/Mark'

export { nowDoing } from '@aries/core/tools'

/** What the running turn is thinking: its last thought. */
function turnThought(items: Item[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user' && it.source !== 'orchestration') break
    if (it.kind === 'reasoning') return it.text
  }
  return ''
}

/**
 * While the agent works, at the end of the conversation: Aries's mark being cast, what it is at,
 * and (when a bottom placement owns the clock — Single Clock Owner) how long the turn has run,
 * aligned on the same edge where the settled duration will land; pressed, what it is thinking,
 * whole, under it.
 */
export function LiveRow({
  agent,
  items,
  inline = false,
  placement = 'bottom-left',
}: {
  agent: Agent
  items: Item[]
  inline?: boolean
  /** Active turn-duration placement: bottom placements own the live clock on their matching edge. */
  placement?: TurnDurationPlacement
}) {
  const showClock = isBottomTurnDuration(placement)
  const clockRight = placement === 'bottom-right'
  const [open, setOpen] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!showClock) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [showClock])
  const doing = nowDoing(agent, items)
  const waiting = agent.pending.length > 0
  const thought = turnThought(items).trim()
  const now = Date.now()
  const turnStart = lastTurnStart(items)
  const began = resolveLiveTurnStart(
    agent.id,
    liveTurnKey(items, turnStart),
    turnHumanStartedAt(items, turnStart),
    turnStartedAt(items, turnStart, items.length),
    now,
    agent.lastUserMessageAt || undefined,
  )
  const secs = Math.max(0, Math.floor((now - began) / 1000))
  const word = !doing.word ? t('Working') : doing.detail.trim() ? `${doing.word} ${doing.detail.trim()}` : doing.word
  return (
    // Inline (in a reply's footer row): matches the footer's height, so settling takes its place without a jump.
    <div className={inline ? 'min-h-7 min-w-0 flex-1' : 'pt-2 pb-1'} data-find-skip="" data-testid="live-row">
      <div className="flex min-h-7 w-full items-center gap-2">
        <button
          type="button"
          onClick={() => thought && setOpen(!open)}
          className="-ml-2 flex min-h-7 min-w-0 max-w-full items-center gap-2 rounded-lg px-2 text-left outline-none select-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <WorkingMark />
          <span
            className={cn('min-w-0 shrink truncate text-[14px]', waiting ? 'text-(--warn)' : 'text-muted-foreground')}
          >
            {word}
          </span>
          {showClock && !clockRight && (
            <span className="shrink-0 text-[12px] text-(--fg-faint) tabular-nums">{runTime(secs)}</span>
          )}
          {thought && (
            <ChevronRight
              className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-90')}
            />
          )}
        </button>
        {showClock && clockRight && (
          <span className="ml-auto shrink-0 text-[11.5px] text-(--fg-faint) tabular-nums select-none">
            {runTime(secs)}
          </span>
        )}
      </div>
      {open && thought && (
        <div className="selectable scroll-thin mt-0.5 ml-[26px] max-h-[260px] overflow-y-auto text-[13px] leading-[19px] whitespace-pre-wrap text-muted-foreground">
          {thought}
        </div>
      )}
    </div>
  )
}
