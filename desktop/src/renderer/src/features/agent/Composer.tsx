import { type EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { CircleAlert, Info, Mic, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { setDraft, shareDraftsNow, useApp } from '@/store/app'
import type { SendBehavior } from '@/store/settings'
import { attachFiles, syncFromDoc, useComposerUi } from '../composer/attach'
import { SendAs } from '../composer/bars'
import { draftChangeSpec, isEmpty, MODEL, type Outgoing, outgoing, setTextSpec } from '../composer/doc'
import { bindView, configure, configureRoleMentions, conversationLabel, session, setHandlers } from '../composer/editor'
import { toLog } from '../composer/recall'
import { type SuggestContext, useSuggestions } from '../composer/Suggestions'
import { dictate } from '../composer/dictation'
import { DiskUsage } from '../composer/DiskUsage'
import { DictationStatus } from '../composer/DictationStatus'
import { cancelDictation } from '../composer/speech'
import { hasQuotesFor, useTimelineUi } from '../timeline/store'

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
  crown,
  inside,
  autoFocus,
}: {
  ctx: SuggestContext
  placeholder: string
  onSubmit: (out: Outgoing) => boolean | Promise<boolean>
  onSubmitAs?: (out: Outgoing, behavior: SendBehavior | 'inverted') => boolean | Promise<boolean>
  onStop?: () => void
  onEscape?: () => boolean
  onSendQueued?: () => boolean
  running?: boolean
  busy?: boolean
  suggestion?: string
  controls?: ReactNode
  left?: ReactNode
  above?: ReactNode
  crown?: ReactNode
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
  const providers = useApp((s) => s.providers)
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

  const send = (o: Outgoing, by: (o: Outgoing) => boolean | Promise<boolean>) => {
    const keep = toLog(key, o)
    void Promise.resolve(by(o)).then((went) => {
      if (!went) return
      keep()
      clear()
      shareDraftsNow()
    })
  }

  const latest = useRef({
    submit: () => {},
    submitAs: (_how: 'inverted' | 'interrupt') => {},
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
    submitAs: (how) => {
      const o = message()
      if (!o || busy) return
      if (!running || !onSubmitAs) return latest.current.submit()
      send(o, (m) => onSubmitAs(m, how))
    },
    sendQueued: () => onSendQueued?.() ?? false,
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
      submitAs: (how) => latest.current.submitAs(how),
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
      changed: (s, docChanged) => {
        setState(s)
        if (docChanged === false) return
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

  useEffect(() => {
    if (useComposerUi.getState().shown === key) useComposerUi.setState({ shownCwd: ctx.cwd ?? null })
  }, [key, ctx.cwd])

  useEffect(() => {
    const view = viewRef.current
    const change = view ? draftChangeSpec(view.state, draft) : null
    if (view && change) view.dispatch(change)
  }, [draft, key])

  useLayoutEffect(() => {
    const view = viewRef.current
    if (view) configureRoleMentions(view, providers)
  }, [providers, key])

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
          'overflow-hidden rounded-(--composer-radius) border bg-card shadow-sm transition-colors',
          dropping ? 'border-primary' : 'border-border',
        )}
        onMouseDown={(e) => {
          if (
            (e.target as HTMLElement).closest(
              'button, .cm-content, input, textarea, [data-testid="composer-quote-editor"], [data-testid="command-dock"], [data-testid="queue"], [data-testid="elsewhere"]',
            )
          )
            return
          e.preventDefault()
          viewRef.current?.focus()
        }}
      >
        {crown}
        <div className="px-2 py-2">
          {inside}
          <div
            className={cn('flex w-full items-end gap-1', stacked && 'flex-wrap')}
            data-stacked={stacked || undefined}
          >
            <button
              type="button"
              aria-label={t('Attach')}
              title={t('Attach')}
              onClick={() => file.current?.click()}
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent/70"
            >
              <Plus className="size-(--icon-md)" strokeWidth={1.8} />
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
                className={cn('composer-editor selectable text-lg text-foreground', offered && 'pr-11')}
              />
              {offered && (
                <button
                  type="button"
                  aria-label={t('Use the suggestion')}
                  onClick={() => latest.current.take() && viewRef.current?.focus()}
                  className="absolute top-[3px] right-0 flex h-[22px] items-center rounded-sm bg-foreground/[0.06] px-1.5 text-2xs font-medium text-muted-foreground hover:bg-foreground/10"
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
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => dictate(key)}
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-full disabled:opacity-40',
                dictating
                  ? 'bg-primary/[0.16] text-primary hover:bg-primary/[0.22]'
                  : 'text-muted-foreground hover:bg-accent/70',
              )}
            >
              <Mic className={cn('size-(--icon-md)', dictating && '[&>rect]:fill-current')} />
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
                <span className="size-(--icon-sm) rounded-[3px] bg-foreground" />
              </button>
            )}
          </div>
        </div>
      </div>
      {(left || controls) && (
        <div
          className="@container/controls flex items-center justify-end gap-0.5 px-2 pt-1 has-[.disk-usage]:flex-wrap"
          data-testid="composer-controls"
        >
          {left}
          <DiskUsage />
          {controls}
        </div>
      )}
    </div>
  )
}

export function ComposerHint({ message, error = false }: { message?: string | null; error?: boolean }) {
  if (!message) return null
  return (
    <div className="flex items-center gap-1.5 px-2 pt-1" data-testid="composer-hint">
      {error ? (
        <CircleAlert className="size-(--icon-sm) shrink-0 text-destructive" />
      ) : (
        <Info className="size-(--icon-sm) shrink-0 text-muted-foreground/70" />
      )}
      <span className={cn('selectable min-w-0 shrink text-sm', error ? 'text-destructive' : 'text-muted-foreground')}>
        {message}
      </span>
    </div>
  )
}
