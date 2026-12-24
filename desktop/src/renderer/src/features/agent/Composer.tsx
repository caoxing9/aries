// The composer: one line of
// a card, solid with a hairline round it: attach (+), the text with its
// chips inline, dictation, and while the agent works the way a message
// goes (or the stop square when nothing is typed). No send button: Return
// sends. Under the card, at the right, the agent's model and access mode
// (and in a conversation, at the left, where it works and, at the right,
// its context). The slash-command and `@` list stands over it.

import { type EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { CircleAlert, Info, Mic, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { setDraft, useApp } from '@/store/app'
import type { SendBehavior } from '@/store/settings'
import { attachFiles, syncFromDoc, useComposerUi } from '../composer/attach'
import { SendAs } from '../composer/bars'
import { draftChangeSpec, isEmpty, MODEL, type Outgoing, outgoing, setTextSpec } from '../composer/doc'
import { bindView, configure, conversationLabel, session, setHandlers } from '../composer/editor'
import { toLog } from '../composer/recall'
import { type SuggestContext, useSuggestions } from '../composer/Suggestions'
import { dictate } from '../composer/dictation'
import { DictationStatus } from '../composer/DictationStatus'
import { cancelDictation } from '../composer/speech'
import { hasQuotesFor, useTimelineUi } from '../timeline/store'

export type ComposerContext = SuggestContext

export function Composer({
  ctx,
  placeholder,
  onSubmit,
  onSubmitAs,
  onStop,
  onEscape,
  onSendQueued,
  running = false,
  busy = false,
  suggestion,
  controls,
  left,
  above,
  inside,
  autoFocus,
}: {
  ctx: SuggestContext
  placeholder: string
  /** The message, as the document makes it: true when it went (the composer is cleared then). */
  onSubmit: (out: Outgoing) => boolean | Promise<boolean>
  /** While the agent works: this message, this way (the send-as menu, ⇧⌘Return). */
  onSubmitAs?: (out: Outgoing, behavior: SendBehavior | 'inverted') => boolean | Promise<boolean>
  onStop?: () => void
  /** Escape with no suggestions open: true when taken. */
  onEscape?: () => boolean
  /** ⌃Return: the first queued message sent now; false with none queued. */
  onSendQueued?: () => boolean
  running?: boolean
  busy?: boolean
  /** What the agent guesses comes next: offered in the empty composer, Tab takes it. */
  suggestion?: string
  /** Under the card at the right: the model and the access mode (and the context). */
  controls?: ReactNode
  /** Under the card at the left: where the agent works. */
  left?: ReactNode
  /** Over the card (the bar of a session open elsewhere). */
  above?: ReactNode
  /** Inside the card, over the text (the notes on replies waiting for this message). */
  inside?: ReactNode
  autoFocus?: boolean
}) {
  const key = ctx.key
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [state, setState] = useState<EditorState | null>(null)
  const dropping = useComposerUi((s) => s.dropping)
  const dictating = useComposerUi((s) => s.dictating)
  const transcribing = useComposerUi((s) => s.transcribing)
  const draft = useApp((s) => s.drafts[key] ?? '')
  const file = useRef<HTMLInputElement>(null)
  useZh()

  const hasQuotes = useTimelineUi((s) => hasQuotesFor(s.quotes, key))
  const out = state ? outgoing(state) : null
  const textEmpty = !out || isEmpty(out)
  const empty = textEmpty && !hasQuotes
  const offered = !!suggestion && textEmpty && !hasQuotes && !running && !dictating
  const shownPlaceholder = dictating
    ? t('Listening… press the microphone again when you are done')
    : offered
      ? (suggestion ?? '')
      : placeholder

  // Once the text wraps, the buttons go under it, so its lines have the
  // card's width (in a narrow window the row's buttons left a column empty);
  // back in one row when it is emptied, not on each wrap, or it would flicker.
  const [stacked, setStacked] = useState(false)
  useEffect(() => {
    if (textEmpty) setStacked(false)
  }, [textEmpty])
  useEffect(() => {
    const el = host.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      const line = viewRef.current?.defaultLineHeight ?? 20
      if (el.clientHeight > line * 1.8) setStacked(true)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const suggest = useSuggestions(state, ctx, (spec) => {
    const view = viewRef.current
    if (!view) return
    view.dispatch(spec(view.state))
    view.focus()
  })

  const clear = () => {
    const view = viewRef.current
    if (view) view.dispatch(setTextSpec(view.state, ''))
  }

  const message = (): Outgoing | null => {
    const view = viewRef.current
    if (!view) return null
    syncFromDoc(key)
    return outgoing(view.state, conversationLabel)
  }

  /** Gone: kept for ↑, and the composer cleared. */
  const send = (o: Outgoing, by: (o: Outgoing) => boolean | Promise<boolean>) => {
    const keep = toLog(key, o)
    void Promise.resolve(by(o)).then((went) => {
      if (!went) return
      keep()
      clear()
    })
  }

  // What the editor's keys call, read fresh each time.
  const latest = useRef({
    submit: () => {},
    submitOther: () => {},
    sendQueued: (): boolean => false,
    escape: (): boolean => false,
    menu: suggest.menu,
    editModelChip: suggest.editModelChip,
    take: (): boolean => false,
  })
  latest.current = {
    submit: () => {
      const o = message()
      if (!o || busy) return
      send(o, onSubmit)
    },
    submitOther: () => {
      const o = message()
      if (!o || busy) return
      if (!running || !onSubmitAs) return latest.current.submit()
      send(o, (m) => onSubmitAs(m, 'inverted'))
    },
    sendQueued: () => onSendQueued?.() ?? false,
    // A recording stopped without its words, before what Esc does here.
    escape: () => cancelDictation() || (onEscape?.() ?? false),
    menu: suggest.menu,
    editModelChip: suggest.editModelChip,
    take: () => {
      const view = viewRef.current
      if (!view || !offered || !suggestion) return false
      view.dispatch(setTextSpec(view.state, suggestion))
      return true
    },
  }

  // The editor, made once; each key's state swapped in.
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current ?? undefined,
      state: session(key, () => useApp.getState().drafts[key] ?? ''),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // The key's state is set by the effect below.
  }, [])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const next = session(key, () => useApp.getState().drafts[key] ?? '')
    if (view.state !== next) view.setState(next)
    setState(view.state)
    const unbind = bindView(key, view)
    const unhandle = setHandlers(key, {
      submit: () => latest.current.submit(),
      submitOther: () => latest.current.submitOther(),
      sendQueued: () => latest.current.sendQueued(),
      escape: () => latest.current.escape(),
      menu: (k) => latest.current.menu(k),
      takeSuggestion: () => latest.current.take(),
      paste: (files) => attachFiles(key, files),
      openChip: (d, range) => {
        if (d.kind === 'attachment') {
          useComposerUi.setState({ preview: { key, id: d.id } })
        } else if (d.kind === 'mention' && d.path.startsWith(MODEL) && range) {
          viewRef.current?.focus()
          latest.current.editModelChip(range, d.path)
        }
      },
      changed: (s) => {
        setState(s)
        const text = outgoing(s).text
        if ((useApp.getState().drafts[key] ?? '') !== text) setDraft(key, text)
        syncFromDoc(key)
      },
    })
    useComposerUi.setState({ shown: key })
    return () => {
      unbind()
      unhandle()
      if (useComposerUi.getState().shown === key) useComposerUi.setState({ shown: null, shownCwd: null })
    }
  }, [key])

  // Where a folder dropped is named from.
  useEffect(() => {
    if (useComposerUi.getState().shown === key) useComposerUi.setState({ shownCwd: ctx.cwd ?? null })
  }, [key, ctx.cwd])

  // A change of the draft from elsewhere (the queue taken back, a message given back) replaces the text.
  useEffect(() => {
    const view = viewRef.current
    const change = view ? draftChangeSpec(view.state, draft) : null
    if (view && change) view.dispatch(change)
    // Also one changed while another conversation was on screen (in another window).
  }, [draft, key])

  useEffect(() => {
    const view = viewRef.current
    if (view) configure(view, shownPlaceholder, t('Message'))
  }, [shownPlaceholder, key])

  useEffect(() => {
    if (autoFocus) viewRef.current?.focus()
  }, [autoFocus, key])

  return (
    <div className="relative w-full">
      {above}
      {suggest.panel}
      <div
        data-testid="composer-card"
        className={cn(
          'rounded-(--composer-radius) border bg-card px-2 py-2 shadow-sm transition-colors',
          dropping ? 'border-primary' : 'border-border',
        )}
        // A press on the card that nothing else takes is a press on the text.
        onMouseDown={(e) => {
          if (
            (e.target as HTMLElement).closest(
              'button, .cm-content, input, textarea, [data-testid="composer-quote-editor"]',
            )
          )
            return
          e.preventDefault()
          viewRef.current?.focus()
        }}
      >
        {inside}
        <div className={cn('flex w-full items-end gap-1', stacked && 'flex-wrap')} data-stacked={stacked || undefined}>
          <button
            type="button"
            aria-label={t('Attach')}
            title={t('Attach')}
            onClick={() => file.current?.click()}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent/70"
          >
            <Plus className="size-[18px]" strokeWidth={1.8} />
          </button>
          <input
            ref={file}
            type="file"
            multiple
            hidden
            data-testid="attach-input"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              attachFiles(key, files)
            }}
          />
          <div
            className={cn(
              'relative mx-1 flex min-h-7 min-w-0 flex-1 flex-col justify-center',
              stacked && 'order-first mb-1 basis-full',
            )}
          >
            <div
              ref={host}
              className={cn('composer-editor selectable text-[14px] text-foreground', offered && 'pr-11')}
            />
            {offered && (
              <button
                type="button"
                aria-label={t('Use the suggestion')}
                onClick={() => latest.current.take() && viewRef.current?.focus()}
                className="absolute top-[3px] right-0 flex h-[22px] items-center rounded-sm bg-foreground/[0.06] px-1.5 text-[11px] font-medium text-muted-foreground hover:bg-foreground/10"
              >
                Tab
              </button>
            )}
          </div>
          {stacked && <div className="flex-1" />}
          <DictationStatus />
          <button
            type="button"
            aria-label={dictating ? t('Stop dictating') : t('Dictate')}
            title={dictating ? t('Stop dictating') : t('Dictate')}
            disabled={transcribing}
            // The text keeps the keys: macOS's dictation ends when it loses
            // them, and the press that should stop it would start it again.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => dictate(key)}
            className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-full disabled:opacity-40',
              dictating
                ? 'bg-primary/[0.16] text-primary hover:bg-primary/[0.22]'
                : 'text-muted-foreground hover:bg-accent/70',
            )}
          >
            {/* Filled while it listens. */}
            <Mic className={cn('size-4', dictating && '[&>rect]:fill-current')} />
          </button>
          {running && !empty && onSubmitAs && (
            <SendAs
              onSend={(b) => {
                const o = message()
                if (!o || busy) return
                send(o, (m) => onSubmitAs(m, b))
              }}
            />
          )}
          {running && empty && onStop && (
            <button
              type="button"
              aria-label={t('Stop')}
              title={t('Stop')}
              onClick={onStop}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg hover:bg-accent/70"
            >
              <span className="size-[13px] rounded-[3px] bg-foreground" />
            </button>
          )}
        </div>
      </div>
      {(left || controls) && (
        // One line; narrow, the model and the mode keep only their marks (`@max-[420px]/controls` in their buttons).
        <div
          className="@container/controls flex items-center justify-end gap-0.5 px-2 pt-1"
          data-testid="composer-controls"
        >
          {left}
          {controls}
        </div>
      )}
    </div>
  )
}

/** A line under a composer: an error, or where it starts. */
export function ComposerHint({ message, error = false }: { message?: string | null; error?: boolean }) {
  if (!message) return null
  return (
    <div className="flex items-center gap-1.5 px-2 pt-1" data-testid="composer-hint">
      {error ? (
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
      ) : (
        <Info className="size-3.5 shrink-0 text-muted-foreground/70" />
      )}
      <span
        className={cn('selectable min-w-0 shrink text-[13px]', error ? 'text-destructive' : 'text-muted-foreground')}
      >
        {message}
      </span>
    </div>
  )
}
