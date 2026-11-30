import { ChevronRight, CircleAlert, CircleCheck, Circle, Info, LoaderCircle, Paperclip, RotateCw } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Item } from '@/lib/timeline'
import { cn } from '@/lib/utils'
import { loadOlder, type Timeline as TimelineState } from '@/store/app'
import { ImageViewer } from '../conversation/Attachments'
import { onlyPictureNames } from '../conversation/lib'
import { ReplyActions, UserActions } from '../conversation/MessageActions'
import { sentOf, useConversation } from '../conversation/store'
import { Markdown } from './Markdown'
import { ToolRow } from './ToolRow'

function UserRow({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  // What it carried, when it was sent from here (the service keeps the text alone).
  const sent = useConversation(() => sentOf(item))
  const [shown, setShown] = useState<string | null>(null)
  const picturesOnly = !!sent && onlyPictureNames(item.text, sent.imageNames)
  return (
    <div className="group my-5 flex flex-col items-end" data-prompt>
      {sent && sent.thumbs.length > 0 && (
        <div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {sent.thumbs.map((url, i) => (
            <button
              key={i}
              type="button"
              onClick={() => setShown(sent.images[i] ?? url)}
              className="overflow-hidden rounded-xl border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              title={sent.imageNames[i]}
            >
              <img src={url} alt={sent.imageNames[i] ?? ''} className="max-h-40 max-w-60 object-cover" />
            </button>
          ))}
        </div>
      )}
      {!picturesOnly && (
        <div className="selectable max-w-[85%] rounded-2xl bg-secondary px-4 py-2.5 text-[14.5px] leading-[1.6] whitespace-pre-wrap break-words">
          {item.text}
        </div>
      )}
      {sent && sent.files.length > 0 && (
        <div className="mt-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {sent.files.map((name, i) => (
            <span key={i} className="flex h-7 items-center gap-1.5 rounded-lg border bg-card px-2 text-[12px] text-muted-foreground">
              <Paperclip className="size-3" />
              <span className="max-w-48 truncate">{name}</span>
            </span>
          ))}
        </div>
      )}
      <UserActions item={item} />
      <ImageViewer url={shown} onClose={() => setShown(null)} />
    </div>
  )
}

function AssistantRow({ item }: { item: Extract<Item, { kind: 'assistant' }> }) {
  return (
    <div className="group my-3">
      <Markdown text={item.text} />
      <ReplyActions text={item.text} />
    </div>
  )
}

function ReasoningRow({ item, live }: { item: Extract<Item, { kind: 'reasoning' }>; live: boolean }) {
  const [open, setOpen] = useState(false)
  if (!item.text.trim()) return null
  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground"
      >
        <span className={cn(live && 'shimmer-text')}>{live ? 'Thinking' : 'Thought'}</span>
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="selectable mt-1 ml-1.5 border-l-2 pl-3 text-[13px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {item.text}
        </div>
      )}
    </div>
  )
}

function TodoRow({ item }: { item: Extract<Item, { kind: 'todo' }> }) {
  return (
    <div className="my-3 rounded-lg border bg-card px-3 py-2">
      {item.lines.map((line, i) => (
        <div key={i} className="flex items-start gap-2 py-0.5 text-[13px]">
          {line.done ? (
            <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-success" />
          ) : line.doing ? (
            <LoaderCircle className="mt-0.5 size-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60" />
          )}
          <span className={cn(line.done && 'text-muted-foreground line-through', line.doing && 'font-medium')}>
            {line.doing ?? line.text}
          </span>
        </div>
      ))}
    </div>
  )
}

const Row = memo(function Row({ item, last, running }: { item: Item; last: boolean; running: boolean }) {
  switch (item.kind) {
    case 'user':
      return <UserRow item={item} />
    case 'assistant':
      return <AssistantRow item={item} />
    case 'reasoning':
      return <ReasoningRow item={item} live={last && running} />
    case 'tool':
      return <ToolRow tool={item} />
    case 'todo':
      return <TodoRow item={item} />
    case 'error':
      return (
        <div className="selectable my-3 flex gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[13px] text-destructive">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          <span className="whitespace-pre-wrap break-words">{item.message}</span>
        </div>
      )
    case 'notice':
      return (
        <div className="my-3 flex items-center gap-2 text-[12.5px] text-muted-foreground">
          <Info className="size-3.5" />
          {item.message}
        </div>
      )
    case 'retry':
      return (
        <div className="my-3 flex items-center gap-2 text-[12.5px] text-warning">
          <RotateCw className="size-3.5" />
          Retrying ({item.attempt}/{item.max}){item.status ? ` · ${item.status}` : ''} {item.error}
        </div>
      )
  }
})

/** How close to the end counts as being at it. */
const STICK_PX = 80

export function Timeline({
  agentId,
  timeline,
  running,
  footer,
  scrollRef,
  onFarFromEnd,
  readOnly = false,
}: {
  agentId: string
  timeline: TimelineState | undefined
  running: boolean
  footer?: React.ReactNode
  /** The scrolling element, for find and the outline. */
  scrollRef?: React.RefObject<HTMLDivElement | null>
  /** Told when the end goes more than a screen away, and when it comes back. */
  onFarFromEnd?: (far: boolean) => void
  /** A sub-agent's: older rows are not paged in. */
  readOnly?: boolean
}) {
  const own = useRef<HTMLDivElement>(null)
  const scroller = scrollRef ?? own
  const far = useRef(false)
  const atEnd = useRef(true)
  // Kept while older rows are put above, so what is on screen stays put.
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const items = timeline?.items ?? []
  const last = items[items.length - 1]

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (anchor.current) {
      el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height)
      anchor.current = null
    } else if (atEnd.current) {
      el.scrollTop = el.scrollHeight
    }
  })

  // Another conversation opens at its end.
  useEffect(() => {
    atEnd.current = true
    anchor.current = null
    if (far.current) {
      far.current = false
      onFarFromEnd?.(false)
    }
  }, [agentId])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    atEnd.current = gap < STICK_PX
    if (onFarFromEnd && gap > el.clientHeight !== far.current) {
      far.current = !far.current
      onFarFromEnd(far.current)
    }
    if (!readOnly && el.scrollTop < 400 && timeline?.hasOlder && !timeline.loadingOlder) {
      anchor.current = { height: el.scrollHeight, top: el.scrollTop }
      void loadOlder(agentId)
    }
  }

  // Working, and nothing being written to show it.
  const working = running && !(last?.kind === 'assistant' || (last?.kind === 'tool' && last.status === 'running') || last?.kind === 'reasoning')

  return (
    <div ref={scroller} onScroll={onScroll} className="scroll-thin relative flex-1 overflow-y-auto" data-testid="timeline">
      <div className="mx-auto w-full max-w-[760px] px-6 pt-6 pb-4">
        {timeline?.loadingOlder && (
          <div className="flex justify-center py-2">
            <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
          </div>
        )}
        {timeline?.loading && items.length === 0 && (
          <div className="flex justify-center py-16">
            <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
          </div>
        )}
        {timeline?.error && items.length === 0 && (
          <p className="py-16 text-center text-[13px] text-destructive">{timeline.error}</p>
        )}
        {timeline && !timeline.loading && !timeline.error && !running && items.length === 0 && (
          <p className="py-16 text-center text-[13px] text-muted-foreground">Nothing here yet.</p>
        )}
        {items.map((item, i) => (
          <div key={i} data-row={i}>
            <Row item={item} last={i === items.length - 1} running={running} />
          </div>
        ))}
        {working && (
          <div className="my-3 flex items-center gap-2 px-1.5 text-[13px]">
            <span className="size-1.5 rounded-full bg-primary pulse-dot" />
            <span className="shimmer-text">Working…</span>
          </div>
        )}
        {footer}
      </div>
    </div>
  )
}
