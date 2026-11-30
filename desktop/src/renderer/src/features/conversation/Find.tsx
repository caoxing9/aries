import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { cycle, matchOffsets } from './lib'

// The matches are painted with the CSS Custom Highlight API: ranges over
// the conversation's text nodes, nothing in the DOM changed, so Markdown,
// code blocks and selection stay as they are.
const ALL = 'sophon-find'
const CURRENT = 'sophon-find-current'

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

  useEffect(() => {
    if (open) {
      input.current?.focus()
      input.current?.select()
    } else {
      clear()
      setRanges([])
    }
  }, [open])

  useEffect(() => () => clear(), [])

  // Found again as the query or the conversation changes; the current one
  // stays the nearest to where it was.
  useLayoutEffect(() => {
    const root = scroller.current
    if (!open || !root || !query.trim()) {
      clear()
      setRanges([])
      return
    }
    const found = rangesIn(root, query)
    setRanges(found)
    setIndex((i) => (found.length ? Math.min(i, found.length - 1) : 0))
    highlights()?.set(ALL, new Highlight(...found))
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
      className="absolute top-3 right-5 z-20 flex h-9 items-center gap-1 rounded-lg border bg-popover pr-1 pl-2.5 shadow-lg"
      data-testid="find"
      data-find-skip
    >
      <Search className="size-3.5 shrink-0 text-muted-foreground" />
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
        placeholder="Find in conversation"
        aria-label="Find in conversation"
        className="h-full w-52 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground/70"
      />
      <span
        className={cn(
          'min-w-14 text-right text-[12px] tabular-nums',
          query && !ranges.length ? 'text-destructive' : 'text-muted-foreground',
        )}
      >
        {query ? (ranges.length ? `${index + 1} of ${ranges.length}` : 'No results') : ''}
      </span>
      <div className="mx-0.5 h-4 w-px bg-border" />
      <Button variant="ghost" size="icon-xs" title="Previous (⇧↵)" aria-label="Previous match" disabled={!ranges.length} onClick={() => go(-1)}>
        <ChevronUp className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-xs" title="Next (↵)" aria-label="Next match" disabled={!ranges.length} onClick={() => go(1)}>
        <ChevronDown className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-xs" title="Close (Esc)" aria-label="Close find" onClick={onClose}>
        <X className="size-3.5" />
      </Button>
    </div>
  )
}
