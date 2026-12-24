// Context-aware next-step pills generated from the user's AI-learned habits.
// Compact scannable action labels live above the composer; hover shows only the
// full prompt text to be inserted. Click fills the draft; ⌘+click sends.

import { Sparkles, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { visibleHabitSuggestions } from '@aries/core/experiments'
import type { Agent, HabitSuggestion } from '@aries/core/model'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, tf, useZh } from '@/i18n'
import { client, setDraft, useApp } from '@/store/app'
import { useComposerUi } from '../composer/attach'
import { setTextSpec } from '../composer/doc'
import { viewOf } from '../composer/editor'
import { sendFromComposer, useConversation } from '../conversation/store'
import { hasQuotesFor, useTimelineUi } from '../timeline/store'

const NO_ATTACHMENTS: never[] = []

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

  return (
    <div
      className="mb-2 flex flex-wrap items-center gap-1.5 px-0.5"
      data-testid="habit-suggestions"
      aria-label={t('Habit Suggestions')}
    >
      {items.map((item) => (
        <Tooltip key={item.id} delayDuration={220}>
          <TooltipTrigger asChild>
            <div className="group inline-flex max-w-full items-center rounded-full border border-border bg-card shadow-xs transition-colors hover:border-primary/45 hover:bg-accent/55">
              <button
                type="button"
                aria-label={tf('Use suggestion “{}”', item.label)}
                onClick={(e) => apply(item, e.metaKey || e.ctrlKey)}
                className="inline-flex h-[30px] min-w-0 items-center gap-1.5 rounded-l-full pr-1.5 pl-2.5 text-[12.5px] font-medium text-foreground outline-none"
              >
                <Sparkles className="size-3 shrink-0 text-primary/85" strokeWidth={2} />
                <span className="truncate">{item.label}</span>
              </button>
              <button
                type="button"
                aria-label={t('Dismiss suggestion')}
                title={t('Dismiss suggestion')}
                onClick={(e) => {
                  e.stopPropagation()
                  dismiss(item.id)
                }}
                className="mr-1 flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity group-hover:opacity-75 hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:opacity-100"
              >
                <X className="size-2.5" strokeWidth={2.4} />
              </button>
            </div>
          </TooltipTrigger>
          {item.prompt !== item.label && (
            <TooltipContent
              side="top"
              sideOffset={6}
              className="max-w-[340px] rounded-[9px] border border-border bg-popover px-2.5 py-1.5 text-[12.5px] leading-snug font-normal text-popover-foreground shadow-md [&>span]:hidden"
            >
              {item.prompt}
            </TooltipContent>
          )}
        </Tooltip>
      ))}
    </div>
  )
}
