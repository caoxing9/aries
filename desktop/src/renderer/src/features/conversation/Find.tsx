import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { cycle, matchOffsets } from '@aries/core/conversation'

// The matches are painted with the CSS Custom Highlight API: ranges over
// the conversation's text nodes, nothing in the DOM changed, so Markdown,
// code blocks and selection stay as they are.
const ALL = 'aries-find'
const CURRENT = 'aries-find-current'

const highlights = (): HighlightRegistry | undefined => (typeof CSS !== 'undefined' ? CSS.highlights : undefined)

function rangesIn(root: HTMLElement, query: string): Range[] {
  const out: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const parent = node.parentElement
      if (!parent || parent.closest('[data-find-skip]')) return NodeFilter.FILTER_REJECT
      return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const at of matchOffsets(node.nodeValue ?? '', query)) {
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + query.length)
      out.push(range)
    }
  }
  return out
}

function clear(): void {
  highlights()?.delete(ALL)
  highlights()?.delete(CURRENT)
}

/**
 * Find in the conversation (⌘F): every match over what is loaded
 * highlighted, Enter and Shift+Enter (or the arrows) to go from one to the
 * next, Esc to close.
 */
export function FindBar({
  open,
  onClose,
  scroller,
  version,
}: {
  open: boolean
  onClose: () => void
  scroller: RefObject<HTMLDivElement | null>
  /** Changes when the conversation does: the matches are found again. */
  version: unknown
}) {
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [ranges, setRanges] = useState<Range[]>([])
  const [index, setIndex] = useState(0)
  const hasHighlights = useRef(false)
  const lastSearchKey = useRef<{ open: boolean; query: string }>({ open: false, query: '' })

  useEffect(() => {
    if (open) {
      input.current?.focus()
      input.current?.select()
    } else {
      if (hasHighlights.current) {
        clear()
        hasHighlights.current = false
      }
      setRanges((prev) => (prev.length ? [] : prev))
    }
  }, [open])

  useEffect(() => () => clear(), [])

  // Found again as the query or the conversation changes; the current one
  // stays the nearest to where it was. Streaming updates debounce so every token
  // doesn't synchronously walk the full DOM.
  useLayoutEffect(() => {
    const root = scroller.current
    if (!open || !root || !query.trim()) {
      lastSearchKey.current = { open, query }
      if (hasHighlights.current) {
        clear()
        hasHighlights.current = false
      }
      setRanges((prev) => (prev.length ? [] : prev))
      return
    }
    const immediate = lastSearchKey.current.open !== open || lastSearchKey.current.query !== query
    lastSearchKey.current = { open, query }
    const run = () => {
      const el = scroller.current
      if (!el) return
      const found = rangesIn(el, query)
      setRanges(found)
      setIndex((i) => (found.length ? Math.min(i, found.length - 1) : 0))
      highlights()?.set(ALL, new Highlight(...found))
      hasHighlights.current = true
    }
    if (immediate) {
      run()
      return
    }
    const timer = setTimeout(run, 150)
    return () => clearTimeout(timer)
  }, [open, query, version, scroller])

  useLayoutEffect(() => {
    const range = ranges[index]
    if (!open || !range) {
      highlights()?.delete(CURRENT)
      return
    }
    highlights()?.set(CURRENT, new Highlight(range))
    const root = scroller.current
    if (!root) return
    const box = range.getBoundingClientRect()
    const frame = root.getBoundingClientRect()
    if (box.top < frame.top + 60 || box.bottom > frame.bottom - 60) {
      root.scrollTo({ top: root.scrollTop + box.top - frame.top - frame.height / 3, behavior: 'smooth' })
    }
  }, [ranges, index, open, scroller])

  const go = (step: 1 | -1) => setIndex((i) => cycle(i, ranges.length, step))

  if (!open) return null
  return (
    <div
      className="absolute top-2 right-6 z-20 flex h-10 w-[360px] items-center gap-1 rounded-xl border bg-popover/95 pr-1 pl-3 shadow-lg backdrop-blur"
      data-testid="find"
      data-find-skip
    >
      <Search className="size-[15px] shrink-0 text-muted-foreground" />
      <input
        ref={input}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setIndex(0)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            go(e.shiftKey ? -1 : 1)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose()
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            go(1)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            go(-1)
          }
        }}
        placeholder={t('Find in conversation')}
        aria-label={t('Find in conversation')}
        className="ml-1 h-7 min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/70"
      />
      <span className={cn('shrink-0 text-right text-[12px] text-muted-foreground tabular-nums')}>
        {query.trim() ? (ranges.length ? `${index + 1} / ${ranges.length}` : t('No results')) : ''}
      </span>
      <div className="mx-1 h-[18px] w-px bg-border" />
      <Button
        variant="ghost"
        size="icon-xs"
        title={t('Previous match')}
        aria-label={t('Previous match')}
        disabled={!ranges.length}
        onClick={() => go(-1)}
      >
        <ChevronUp className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title={t('Next match')}
        aria-label={t('Next match')}
        disabled={!ranges.length}
        onClick={() => go(1)}
      >
        <ChevronDown className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-xs" title={t('Close find')} aria-label={t('Close find')} onClick={onClose}>
        <X className="size-3.5" />
      </Button>
    </div>
  )
}
