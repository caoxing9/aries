import { ArrowUp, Square } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * The message box: Enter sends, Shift+Enter breaks the line (an input
 * method's Enter, choosing a word, does neither). While the agent works the
 * send button stops it when there is nothing typed.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  running = false,
  busy = false,
  placeholder,
  autoFocus,
  toolbar,
  suggestion,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onStop?: () => void
  running?: boolean
  busy?: boolean
  placeholder: string
  autoFocus?: boolean
  toolbar?: ReactNode
  /** What the user will likely say next: Tab takes it. */
  suggestion?: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
    // A scroll bar only once it is as tall as it grows.
    el.style.overflowY = el.scrollHeight > 320 ? 'auto' : 'hidden'
  }, [value])

  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])

  const empty = !value.trim()
  const showSuggestion = empty && !running && !!suggestion

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Tab' && showSuggestion && suggestion) {
      e.preventDefault()
      onChange(suggestion)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      if (!empty && !busy) onSubmit()
    }
    if (e.key === 'Escape' && running && onStop) {
      e.preventDefault()
      onStop()
    }
  }

  return (
    <div
      className={cn(
        'rounded-2xl border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04),0_4px_16px_rgba(0,0,0,0.04)] transition-shadow',
        'focus-within:border-ring/50 focus-within:shadow-[0_1px_2px_rgba(0,0,0,0.05),0_6px_24px_rgba(0,0,0,0.07)]',
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault()
          ref.current?.focus()
        }
      }}
    >
      <textarea
        ref={ref}
        rows={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={showSuggestion ? `${suggestion}  ⇥` : placeholder}
        className="selectable scroll-thin block max-h-80 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[14.5px] leading-[1.55] outline-none placeholder:text-muted-foreground/70"
      />
      <div className="flex items-center gap-1 px-2 pb-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5">{toolbar}</div>
        {running && empty && onStop ? (
          <Button variant="secondary" size="icon" className="rounded-full" title="Stop (Esc)" onClick={onStop}>
            <Square className="size-3.5 fill-current" />
          </Button>
        ) : (
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            title="Send (Enter)"
            disabled={empty || busy}
            onClick={onSubmit}
          >
            <ArrowUp className="size-4" strokeWidth={2.4} />
          </Button>
        )}
      </div>
    </div>
  )
}
