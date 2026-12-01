import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '@/i18n'
import type { Agent } from '@sophon/core/model'
import type { Item } from '@sophon/core/timeline'
import { cn } from '@/lib/utils'
import { targetShown } from '@sophon/core/fold'
import { runTime } from '@sophon/core/text'
import { toolVerb } from './ToolRow'

/** What the agent does now: its step's kind, a word for it and its detail. */
export function nowDoing(agent: Agent, items: Item[]): { kind: string; word: string; detail: string } {
  const p = agent.pending[0]
  if (p) return { kind: '', word: p.kind === 'question' ? t('Waiting for your answer') : t('Waiting for approval'), detail: p.title }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'tool' && it.status === 'running') {
      // Shown as it begins to be written: its input still coming.
      const what = it.summary.trim() ? targetShown(it.detailType, it.summary) : t('writing it…')
      return { kind: it.detailType, word: toolVerb(it.detailType, it.name), detail: what }
    }
    if (it.kind === 'reasoning') return { kind: 'thinking', word: t('Thinking'), detail: '' }
    if (it.kind === 'assistant') return { kind: 'said', word: t('Writing a reply'), detail: '' }
  }
  return { kind: '', word: '', detail: '' }
}

/** When the running turn began: its message, as the host recorded it (ms). */
function turnBegan(items: Item[]): number | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') {
      const at = Date.parse(it.at ?? '')
      return Number.isFinite(at) ? at : undefined
    }
  }
  return undefined
}

/** What the running turn is thinking: its last thought. */
function turnThought(items: Item[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') break
    if (it.kind === 'reasoning') return it.text
  }
  return ''
}

/** The dots, each behind the one before: its size (px) and how clearly it shows. */
const ORBIT = [
  [4, 1],
  [3.25, 0.7],
  [2.5, 0.4],
] as const

/**
 * The agent at work, as Claude's: three dots in the accent going round a
 * centre, each a little smaller and fainter than the one ahead, a trail.
 * Held still under "Reduce motion".
 */
export function GoingDots() {
  return (
    <span className="going-orbit relative inline-block size-3.5 shrink-0" aria-hidden>
      {ORBIT.map(([size, opacity], i) => (
        <span
          key={i}
          className="absolute top-1/2 left-1/2 rounded-full bg-primary"
          style={{
            width: size,
            height: size,
            opacity,
            // Round the centre, 4.5px out, 70° behind the one ahead.
            transform: `translate(-50%, -50%) rotate(${-i * 70}deg) translateY(-4.5px)`,
          }}
        />
      ))}
    </span>
  )
}

/**
 * While the agent works, at the end of the conversation (Claude Code's):
 * dots going, what it is at, how long the turn has run; pressed, what it
 * is thinking, whole, under it. The dots line up with the replies' text;
 * the row's highlight reaches past them on the left as on the right.
 */
export function LiveRow({ agent, items }: { agent: Agent; items: Item[] }) {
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
    <div className="pt-2 pb-1" data-find-skip="" data-testid="live-row">
      <button
        type="button"
        onClick={() => thought && setOpen(!open)}
        className="-ml-2 flex min-h-[26px] max-w-full items-center gap-2 self-start rounded-lg px-2 text-left outline-none select-none hover:bg-(--hl) focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <GoingDots />
        <span className={cn('min-w-0 shrink truncate text-[14px]', waiting ? 'text-(--warn)' : 'text-muted-foreground')}>{word}</span>
        <span className="shrink-0 text-[12px] text-(--fg-faint) tabular-nums">{runTime(secs)}</span>
        {thought && <ChevronRight className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-90')} />}
      </button>
      {open && thought && (
        <div className="selectable scroll-thin mt-0.5 ml-[26px] max-h-[260px] overflow-y-auto text-[13px] leading-[19px] whitespace-pre-wrap text-muted-foreground">
          {thought}
        </div>
      )}
    </div>
  )
}
