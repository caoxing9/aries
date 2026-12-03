import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import type { Agent } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { runTime } from '@aries/core/text'
import { nowDoing, turnBegan } from '@aries/core/tools'
import { WorkingMark } from '../shell/Mark'

export { nowDoing } from '@aries/core/tools'

/** What the running turn is thinking: its last thought. */
function turnThought(items: Item[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'reasoning') return it.text
  }
  return ''
}

/**
 * While the agent works, at the end of the conversation (Claude Code's):
 * Aries's mark being cast, what it is at, how long the turn has run; pressed, what it
 * is thinking, whole, under it. The mark lines up with the replies' text;
 * the row's highlight reaches past them on the left as on the right.
 */
export function LiveRow({ agent, items, inline = false }: { agent: Agent; items: Item[]; inline?: boolean }) {
  const [open, setOpen] = useState(false)
  const [mounted] = useState(() => Date.now())
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  const doing = nowDoing(agent, items)
  const waiting = agent.pending.length > 0
  const thought = turnThought(items).trim()
  const began = turnBegan(items) ?? mounted
  const secs = Math.max(0, Math.floor((Date.now() - (began <= Date.now() ? began : mounted)) / 1000))
  const word = !doing.word ? t('Working') : doing.detail.trim() ? `${doing.word} ${doing.detail.trim()}` : doing.word
  return (
    // Inline (in a reply's actions' row): as tall as that row, so the actions take its place without a jump.
    <div className={inline ? 'mt-0.5 min-h-7 min-w-0 flex-1' : 'pt-2 pb-1'} data-find-skip="" data-testid="live-row">
      <button
        type="button"
        onClick={() => thought && setOpen(!open)}
        className="-ml-2 flex min-h-7 max-w-full items-center gap-2 self-start rounded-lg px-2 text-left outline-none select-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <WorkingMark />
        <span
          className={cn('min-w-0 shrink truncate text-[14px]', waiting ? 'text-(--warn)' : 'text-muted-foreground')}
        >
          {word}
        </span>
        <span className="shrink-0 text-[12px] text-(--fg-faint) tabular-nums">{runTime(secs)}</span>
        {thought && (
          <ChevronRight
            className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-90')}
          />
        )}
      </button>
      {open && thought && (
        <div className="selectable scroll-thin mt-0.5 ml-[26px] max-h-[260px] overflow-y-auto text-[13px] leading-[19px] whitespace-pre-wrap text-muted-foreground">
          {thought}
        </div>
      )}
    </div>
  )
}
