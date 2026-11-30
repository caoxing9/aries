import { ArrowUp, Square } from 'lucide-react'
import { type ClipboardEvent, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { AttachButton, AttachmentChips, DropOverlay, useFileDrop } from '../conversation/Attachments'
import { addFiles, useConversation } from '../conversation/store'
import { type ComposerContext, useSuggest } from '../conversation/Suggest'

export type { ComposerContext }

/**
 * The message box: Enter sends, Shift+Enter breaks the line (an input
 * method's Enter, choosing a word, does neither). While the agent works the
 * send button stops it when there is nothing typed. With a `context` it
 * takes pictures and files (pasted, dropped or picked), and offers the
 * agent's slash commands on `/` and the folder's files on `@`.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  onSubmitOther,
  onStop,
  onEscape,
  running = false,
  busy = false,
  placeholder,
  autoFocus,
  toolbar,
  suggestion,
  context,
  sendAs,
  above,
  textareaRef,
  dropZone = true,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  /** Shift+Cmd+Enter while the agent works: the other way from the setting (queued, or into the turn). */
  onSubmitOther?: () => void
  onStop?: () => void
  /** Esc with nothing else to close; true when it was taken. */
  onEscape?: () => boolean
  running?: boolean
  busy?: boolean
  placeholder: string
  autoFocus?: boolean
  toolbar?: ReactNode
  /** What the user will likely say next: Tab takes it. */
  suggestion?: string
  context?: ComposerContext
  /** Beside Send while the agent works and something is typed: how it goes. */
  sendAs?: ReactNode
  /** Inside the box, over the text (a queue, a bar). */
  above?: ReactNode
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>
  /** Files dropped on the box attach (off where a larger area around it takes them). */
  dropZone?: boolean
}) {
  const own = useRef<HTMLTextAreaElement>(null)
  const ref = textareaRef ?? own
  const key = context?.key
  const attachments = useConversation((s) => (key ? (s.attachments[key]?.length ?? 0) : 0))
  const uploading = useConversation((s) =>
    key ? (s.attachments[key] ?? []).some((a) => a.kind === 'file' && a.status === 'uploading') : false,
  )
  const suggest = useSuggest({ value, onChange, textarea: ref, context })
  const drop = useFileDrop(dropZone ? key : undefined)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
    // A scroll bar only once it is as tall as it grows.
    el.style.overflowY = el.scrollHeight > 320 ? 'auto' : 'hidden'
  }, [value, ref])

  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus, ref])

  const empty = !value.trim() && attachments === 0
  const showSuggestion = !value.trim() && attachments === 0 && !running && !!suggestion
  const blocked = empty || busy || uploading

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (suggest.onKeyDown(e)) return
    if (e.key === 'Tab' && showSuggestion && suggestion) {
      e.preventDefault()
      onChange(suggestion)
      return
    }
    if (e.key === 'Enter' && e.shiftKey && (e.metaKey || e.ctrlKey) && running && onSubmitOther) {
      e.preventDefault()
      if (!blocked) onSubmitOther()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      if (!blocked) onSubmit()
      return
    }
    if (e.key === 'Escape') {
      if (onEscape?.()) {
        e.preventDefault()
        return
      }
      if (running && onStop) {
        e.preventDefault()
        onStop()
      }
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!key) return
    const files = Array.from(e.clipboardData.files)
    if (files.length === 0) return
    e.preventDefault()
    void addFiles(key, files)
  }

  return (
    <div className="relative">
      {suggest.popup}
      <div
        className={cn(
          'relative rounded-2xl border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04),0_4px_16px_rgba(0,0,0,0.04)] transition-shadow',
          'focus-within:border-ring/50 focus-within:shadow-[0_1px_2px_rgba(0,0,0,0.05),0_6px_24px_rgba(0,0,0,0.07)]',
        )}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault()
            ref.current?.focus()
          }
        }}
        {...drop.handlers}
      >
        {above}
        {key && <AttachmentChips attachKey={key} />}
        <textarea
          ref={ref}
          rows={1}
          value={value}
          onChange={(e) => {
            onChange(e.target.value)
            suggest.setCaret(e.target.selectionStart ?? e.target.value.length)
          }}
          onKeyDown={onKeyDown}
          onKeyUp={suggest.onCaret}
          onClick={suggest.onCaret}
          onSelect={suggest.onCaret}
          onPaste={onPaste}
          placeholder={showSuggestion ? `${suggestion}  ⇥` : placeholder}
          aria-label="Message"
          className="selectable scroll-thin block max-h-80 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[14.5px] leading-[1.55] outline-none placeholder:text-muted-foreground/70"
        />
        <div className="flex items-center gap-1 px-2 pb-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5">
            {key && <AttachButton attachKey={key} />}
            {toolbar}
          </div>
          {running && !empty && sendAs}
          {running && empty && onStop ? (
            <Button variant="secondary" size="icon" className="rounded-full" title="Stop (Esc)" aria-label="Stop" onClick={onStop}>
              <Square className="size-3.5 fill-current" />
            </Button>
          ) : (
            <Button
              variant="primary"
              size="icon"
              className="rounded-full"
              title={uploading ? 'Uploading…' : 'Send (Enter)'}
              aria-label="Send"
              disabled={blocked}
              onClick={onSubmit}
            >
              <ArrowUp className="size-4" strokeWidth={2.4} />
            </Button>
          )}
        </div>
        <DropOverlay shown={drop.over} />
      </div>
    </div>
  )
}
