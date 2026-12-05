import { useMemo, useState } from 'react'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { turns } from '@aries/core/fold'
import { goToRow } from '../timeline/store'
import { splitNotes, splitQuotes } from '@aries/core/text'

/** The latest turns: a rail longer than the window helps no one. */
const MOST = 60

/** A message's first line; a message of notes alone, its first comment. */
function firstLine(text: string): string {
  const [notes, afterNotes] = splitNotes(text)
  const [quotes, body] = splitQuotes(afterNotes)
  const first = body.split('\n')[0]?.trim()
  if (first) return first
  const q = quotes[0]
  if (q) return `${q.source}: ${q.text}`.split('\n')[0] ?? ''
  const n = notes[0]
  return (n ? n.comment || n.quote : '').split('\n')[0] ?? ''
}

/**
 * The conversation's turns down its left edge, as T3 Code's: a tick per
 * message of the user's (longer for a longer one); under the pointer, a
 * card with the message and how the reply begins; a press goes to it.
 */
export function TurnRail({ agentId, items }: { agentId: string; items: Item[] }) {
  const list = useMemo(() => turns(items, firstLine), [items])
  const [over, setOver] = useState<number | null>(null)
  // One message needs no map.
  if (list.length < 2) return null
  return (
    <div
      className="pointer-events-none absolute inset-y-0 left-1 z-10 flex flex-col justify-center"
      data-testid="turn-rail"
    >
      <div className="pointer-events-auto flex flex-col items-start">
        {list.slice(-MOST).map((turn) => {
          const width = 8 + Math.min(Array.from(turn.message).length, 40) * 0.35
          const on = over === turn.index
          return (
            <div
              key={turn.index}
              className="relative"
              onMouseEnter={() => setOver(turn.index)}
              onMouseLeave={() => setOver((o) => (o === turn.index ? null : o))}
            >
              <button
                type="button"
                aria-label={turn.message}
                onClick={() => goToRow(agentId, turn.index)}
                className="flex h-[9px] w-[26px] items-center"
              >
                <span
                  className={cn('h-0.5 rounded-[1px] transition-colors', on ? 'bg-foreground' : 'bg-foreground/12')}
                  style={{ width }}
                />
              </button>
              <div
                className={cn(
                  'pointer-events-none absolute top-[-14px] left-[30px] flex w-[320px] flex-col gap-1 rounded-xl border bg-popover/95 p-3 shadow-lg backdrop-blur transition-opacity',
                  on ? 'opacity-100' : 'opacity-0',
                )}
              >
                <span className="truncate text-[14px] font-semibold text-foreground">{turn.message}</span>
                {turn.reply && (
                  <span
                    className="text-[12px] leading-[18px] text-muted-foreground"
                    style={{
                      display: '-webkit-box',
                      WebkitLineClamp: 3,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                  >
                    {turn.reply}
                  </span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
