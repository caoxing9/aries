// Editable quoted-context strip inside the main composer and compact sent quote
// cards above user bubbles. Visually structured and inline-editable, while the
// wire payload remains pure LLM-friendly Markdown text (`withQuotes` / `splitQuotes`).

import { ArrowDownToLine, Check, ChevronDown, ChevronRight, FileText, Pencil, Quote, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { t, tf, useZh } from '@/i18n'
import { formatModelDisplay } from '@aries/core/mentions'
import type { QuotedContext } from '@aries/core/text'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { viewOf } from '../composer/editor'
import { quoteInComposer } from '../conversation/MessageActions'
import { type ComposerQuote, quotesFromRecord, removeQuote, updateQuote, useTimelineUi } from './store'

function singleLinePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function ComposerQuoteItem({ agentId, quote }: { agentId: string; quote: ComposerQuote }) {
  const providers = useApp((s) => s.providers)
  const [editing, setEditing] = useState(false)
  const preview = singleLinePreview(quote.text)
  const modelDisplay = quote.provider ? formatModelDisplay(quote.provider, quote.model, providers) : quote.model || ''

  const flattenToBody = () => {
    const label = modelDisplay ? `${quote.source} (${modelDisplay}):` : `${quote.source}:`
    quoteInComposer(agentId, quote.text, label)
    removeQuote(agentId, quote.id)
    setEditing(false)
    viewOf(agentId)?.focus()
  }

  if (editing) {
    return (
      <div
        data-testid="composer-quote-editor"
        className="flex flex-col gap-1.5 rounded-lg border border-primary/35 bg-muted/35 px-2.5 py-2 text-left"
      >
        <div className="flex items-center gap-1.5 text-[12px]">
          {quote.provider ? (
            <Mark provider={quote.provider} size={14} />
          ) : (
            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 truncate font-medium text-foreground">{quote.source}</span>
          {modelDisplay && (
            <span className="hidden min-w-0 shrink truncate text-muted-foreground sm:inline">· {modelDisplay}</span>
          )}
          <div className="ml-auto -mr-1 flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={flattenToBody}
              title={t('Insert as text')}
              className="flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ArrowDownToLine className="size-3" />
              <span>{t('Insert as text')}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false)
                viewOf(agentId)?.focus()
              }}
              className="flex h-6 items-center gap-1 rounded-md bg-primary/12 px-2 text-[11px] font-medium text-primary hover:bg-primary/18"
            >
              <Check className="size-3" />
              <span>{t('Done')}</span>
            </button>
            <button
              type="button"
              aria-label={t('Remove quote')}
              title={t('Remove quote')}
              onClick={() => removeQuote(agentId, quote.id)}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>
        <textarea
          autoFocus
          rows={Math.min(6, Math.max(2, quote.text.split('\n').length))}
          value={quote.text}
          onChange={(e) => updateQuote(agentId, quote.id, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              setEditing(false)
              viewOf(agentId)?.focus()
            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              setEditing(false)
              viewOf(agentId)?.focus()
            }
          }}
          className="scroll-thin max-h-40 min-h-[44px] w-full resize-y rounded-md border border-border/70 bg-background px-2.5 py-1.5 text-[12.5px] leading-relaxed text-foreground outline-none focus:border-primary/50"
        />
      </div>
    )
  }

  return (
    <div
      data-testid="composer-quote-row"
      className="group/q flex h-8 w-full min-w-0 items-center gap-0.5 rounded-lg border border-border/65 bg-muted/35 pr-px pl-3 text-[12px] transition-colors hover:border-border hover:bg-muted/55"
    >
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="flex min-w-0 flex-1 items-center gap-2 pr-1 text-left outline-none"
        title={t('Edit quote')}
      >
        <span className="h-3.5 w-0.5 shrink-0 rounded-full bg-primary/65" />
        {quote.provider ? (
          <Mark provider={quote.provider} size={14} />
        ) : (
          <Quote className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="max-w-[200px] shrink-0 truncate font-medium text-foreground/90">{quote.source}</span>
        {preview && (
          <>
            <span className="shrink-0 text-muted-foreground/45">·</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview}</span>
          </>
        )}
      </button>
      <button
        type="button"
        aria-label={t('Edit quote')}
        title={t('Edit quote')}
        onClick={() => setEditing(true)}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-75 transition-opacity hover:bg-background hover:text-foreground group-hover/q:opacity-100"
      >
        <Pencil className="size-3" />
      </button>
      <button
        type="button"
        aria-label={t('Remove quote')}
        title={t('Remove quote')}
        onClick={() => removeQuote(agentId, quote.id)}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-75 transition-opacity hover:bg-background hover:text-foreground group-hover/q:opacity-100"
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}

/** Compact editable quote cards waiting inside the top of the main composer (`inside` slot). */
export function ComposerQuotes({ agentId }: { agentId: string }) {
  const allQuotes = useTimelineUi((s) => s.quotes)
  const quotes = useMemo(() => quotesFromRecord(allQuotes, agentId), [allQuotes, agentId])
  useZh()
  if (!quotes.length) return null
  return (
    <div className="mb-1.5 flex w-full flex-col gap-1" data-testid="composer-quotes">
      {quotes.map((q) => (
        <ComposerQuoteItem key={q.id} agentId={agentId} quote={q} />
      ))}
    </div>
  )
}

/** Compact collapsible quoted-context card(s) shown over a sent user message bubble. */
export function SentQuotes({ quotes }: { quotes: readonly QuotedContext[] }) {
  const providers = useApp((s) => s.providers)
  const [open, setOpen] = useState(false)
  useZh()
  if (!quotes.length) return null
  const first = quotes[0]
  const label = quotes.length === 1 ? `${t('Quoted')} · ${first.source}` : tf('{} quotes', quotes.length)

  return (
    <div className="flex max-w-full flex-col items-end gap-1.5" data-testid="sent-quotes">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/45 px-2.5 text-[12px] text-foreground/85 select-none transition-colors hover:bg-muted/75"
      >
        {first.provider ? (
          <Mark provider={first.provider} size={13} />
        ) : (
          <Quote className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate font-medium">{label}</span>
        {open ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
        )}
      </button>
      {open && (
        <div className="flex w-full max-w-[480px] flex-col gap-1.5">
          {quotes.map((q, i) => {
            const modelDisplay = q.provider ? formatModelDisplay(q.provider, q.model, providers) : q.model || ''
            return (
              <div
                key={`${q.source}-${i}`}
                className="flex flex-col gap-1 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-left"
              >
                <div className="flex items-center gap-1.5 text-[11.5px]">
                  {q.provider ? (
                    <Mark provider={q.provider} size={12} />
                  ) : (
                    <Quote className="size-3 text-muted-foreground" />
                  )}
                  <span className="truncate font-medium text-foreground/90">{q.source}</span>
                  {modelDisplay && <span className="truncate text-muted-foreground">· {modelDisplay}</span>}
                </div>
                <div className="border-l-2 border-border pl-2.5">
                  <p className={cn('selectable text-[12px] leading-[18px] whitespace-pre-wrap text-muted-foreground')}>
                    {q.text}
                  </p>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
