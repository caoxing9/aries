import { ChevronRight, CircleAlert, CircleCheck, Circle, Info, LoaderCircle, RotateCw } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Item } from '@/lib/timeline'
import { cn } from '@/lib/utils'
import { loadOlder, type Timeline as TimelineState } from '@/store/app'
import { CopyButton, Markdown } from './Markdown'
import { ToolRow } from './ToolRow'

function UserRow({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  return (
    <div className="group my-5 flex flex-col items-end">
      <div className="selectable max-w-[85%] rounded-2xl bg-secondary px-4 py-2.5 text-[14.5px] leading-[1.6] whitespace-pre-wrap break-words">
        {item.text}
      </div>
      <CopyButton text={item.text} className="mt-1 opacity-0 group-hover:opacity-100" />
    </div>
  )
}

function AssistantRow({ item }: { item: Extract<Item, { kind: 'assistant' }> }) {
  return (
    <div className="group my-3">
      <Markdown text={item.text} />
      <CopyButton text={item.text} className="mt-1 -ml-1 opacity-0 group-hover:opacity-100" />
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
}: {
  agentId: string
  timeline: TimelineState | undefined
  running: boolean
  footer?: React.ReactNode
}) {
  const scroller = useRef<HTMLDivElement>(null)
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
  }, [agentId])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
    if (el.scrollTop < 400 && timeline?.hasOlder && !timeline.loadingOlder) {
      anchor.current = { height: el.scrollHeight, top: el.scrollTop }
      void loadOlder(agentId)
    }
  }

  // Working, and nothing being written to show it.
  const working = running && !(last?.kind === 'assistant' || (last?.kind === 'tool' && last.status === 'running') || last?.kind === 'reasoning')

  return (
    <div ref={scroller} onScroll={onScroll} className="scroll-thin relative flex-1 overflow-y-auto">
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
        {items.map((item, i) => (
          <Row key={i} item={item} last={i === items.length - 1} running={running} />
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
