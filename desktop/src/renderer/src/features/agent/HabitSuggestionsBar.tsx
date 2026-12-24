// Context-aware next-step suggestions generated from the user's AI-learned
// habits: words over the composer, brought in by a wave when they are new
// (`@/lib/wave`) and still from then on. Hover shows the full prompt to be
// inserted. Click fills the draft; ⌘+click sends.

import { X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { visibleHabitSuggestions } from '@aries/core/experiments'
import type { Agent, HabitSuggestion } from '@aries/core/model'
import { t, tf, useZh } from '@/i18n'
import { decodeInto } from '@/lib/decode'
import { cn } from '@/lib/utils'
import { rollIn, SEA_HEIGHT } from '@/lib/wave'
import { client, setDraft, useApp } from '@/store/app'
import { useComposerUi } from '../composer/attach'
import { setTextSpec } from '../composer/doc'
import { viewOf } from '../composer/editor'
import { sendFromComposer, useConversation } from '../conversation/store'
import { hasQuotesFor, useTimelineUi } from '../timeline/store'

const NO_ATTACHMENTS: never[] = []
/** The suggestions a wave has brought in already, by conversation: coming back to one, they are just there. */
const seen = new Map<string, string>()
/** The bar's height with the words alone, and what the sea adds while it is there. */
const REST = 30
const SEA = SEA_HEIGHT + 2 - REST

/** Text that settles out of noise. Hidden from a screen reader, which would read the noise: what holds it is labelled. */
function Decoded({ text, delay, each, play }: { text: string; delay: number; each: number; play: boolean }) {
  const el = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (play && el.current) return decodeInto(el.current, text, delay, each)
    if (el.current) el.current.textContent = text
  }, [text, delay, each, play])
  return <span ref={el} aria-hidden />
}

export function HabitSuggestionsBar({
  agent,
  hidden,
}: {
  agent: Agent
  /** True while the agent runs, awaits approval, or dispatches. */
  hidden: boolean
}) {
  useZh()
  const draft = useApp((s) => s.drafts[agent.id] ?? '')
  const dictating = useComposerUi((s) => s.dictating)
  const hasQuotes = useTimelineUi((s) => hasQuotesFor(s.quotes, agent.id))
  const hasAttachments = useConversation((s) => (s.attachments[agent.id] ?? NO_ATTACHMENTS).length > 0)
  const [dismissed, setDismissed] = useState<string[]>([])

  useEffect(() => {
    setDismissed([])
  }, [agent.id, agent.habitSuggestions])

  if (hidden || dictating || hasQuotes || hasAttachments || draft.trim()) return null

  const items = visibleHabitSuggestions(agent.habitSuggestions, agent.promptSuggestion).filter(
    (item) => !dismissed.includes(item.id),
  )
  if (!items.length) return null

  const apply = (item: HabitSuggestion, sendNow: boolean) => {
    if (sendNow) {
      if (sendFromComposer(agent, item.prompt)) {
        setDismissed((prev) => [...prev, item.id])
      }
      return
    }
    const view = viewOf(agent.id)
    if (view) {
      view.dispatch(setTextSpec(view.state, item.prompt))
      view.focus()
    } else {
      setDraft(agent.id, item.prompt)
    }
  }

  const dismiss = (id: string) => {
    setDismissed((prev) => (prev.includes(id) ? prev : [...prev, id]))
    void client.request('habits/dismiss', { agentId: agent.id, suggestionId: id }).catch(() => {})
  }

  return <Band agentId={agent.id} items={items} onApply={apply} onDismiss={dismiss} />
}

function Band({
  agentId,
  items,
  onApply,
  onDismiss,
}: {
  agentId: string
  items: HabitSuggestion[]
  onApply: (item: HabitSuggestion, sendNow: boolean) => void
  onDismiss: (id: string) => void
}) {
  const [over, setOver] = useState<string | null>(null)
  const host = useRef<HTMLDivElement>(null)
  const row = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  // New ones come in on the wave; the rest of a set one was dismissed from is not new.
  const known = seen.get(agentId)?.split('\n') ?? []
  const isNew = items.some((item) => !known.includes(item.id))
  const [rolling, setRolling] = useState(false)
  const [wave, setWave] = useState(0)
  const ids = items.map((item) => item.id).join('\n')

  useLayoutEffect(() => {
    if (!isNew || !host.current || !row.current || !canvas.current) return
    seen.set(agentId, ids)
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    setRolling(true)
    setWave((n) => n + 1)
    // `isNew` is over as soon as it is known: `ids` says when there are others.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, ids])

  // Apart from the above, so that one dismissed on the way does not end the wave.
  useLayoutEffect(() => {
    if (!wave || !host.current || !row.current || !canvas.current) return
    return rollIn({ host: host.current, row: row.current, canvas: canvas.current }, 25, () => setRolling(false))
  }, [wave])

  const told = items.find((item) => item.id === over && item.prompt !== item.label)
  return (
    <div
      ref={host}
      className="relative"
      style={{ height: `calc(${REST}px + var(--sea, 0) * ${SEA}px)` }}
      data-testid="habit-suggestions"
      data-rolling={rolling || undefined}
      role="group"
      aria-label={t('Habit Suggestions')}
    >
      {/* Its lowest dots are 2px over the composer. */}
      <canvas
        ref={canvas}
        aria-hidden
        className="pointer-events-none absolute bottom-0 left-0 text-foreground"
        style={{ height: SEA_HEIGHT }}
      />
      {told && (
        <div
          className="pointer-events-none absolute inset-x-0 z-10 bg-background px-[18px] py-1 text-[13px] leading-5 text-muted-foreground"
          style={{ bottom: `calc(${REST}px + var(--sea, 0) * ${SEA}px)` }}
          data-testid="habit-suggestion-prompt"
        >
          <Decoded key={told.id} text={told.prompt} delay={60} each={Math.min(9, 300 / told.prompt.length)} play />
        </div>
      )}
      <div ref={row} className="absolute bottom-[3px] left-[18px] flex max-w-[calc(100%-36px)] gap-[34px]">
        {items.map((item, i) => (
          <div
            key={item.id}
            className="group relative flex h-6 min-w-0 items-center"
            onPointerEnter={() => setOver(item.id)}
            onPointerLeave={() => setOver(null)}
            onFocus={(e) => e.target.matches(':focus-visible') && setOver(item.id)}
            onBlur={() => setOver(null)}
          >
            {items.length > 1 && (
              <span
                aria-hidden
                className="mr-[5px] shrink-0 -translate-y-1 font-mono text-[10px] leading-none font-medium text-muted-foreground"
              >
                {i + 1}
              </span>
            )}
            <button
              type="button"
              aria-label={tf('Use suggestion “{}”', item.label)}
              aria-description={item.prompt}
              onClick={(e) => onApply(item, e.metaKey || e.ctrlKey)}
              // Lifted by the wave, it is still pressed where it stood.
              className={cn(
                "min-w-0 text-[14px] leading-6 font-medium text-foreground decoration-1 underline-offset-[5px] outline-none after:absolute after:-inset-x-1.5 after:-top-1 after:bottom-0 after:content-[''] group-hover:underline focus-visible:underline",
                rolling && 'after:-bottom-[26px]',
                told && over !== item.id && 'text-muted-foreground',
              )}
            >
              <span className="block truncate">
                <Decoded text={item.label} delay={300 + i * 200} each={55} play={rolling} />
              </span>
            </button>
            <button
              type="button"
              aria-label={t('Dismiss suggestion')}
              title={t('Dismiss suggestion')}
              onClick={() => onDismiss(item.id)}
              className="absolute left-full z-10 flex h-6 w-[26px] items-center justify-center text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100"
            >
              <X className="size-3" strokeWidth={2} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
