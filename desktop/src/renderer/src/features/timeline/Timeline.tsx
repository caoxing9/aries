import { ArrowRight, ChevronDown, CircleAlert, Copy, File, ImageIcon, RotateCw, Users } from 'lucide-react'
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isZh, t, tf } from '@/i18n'
import { type Agent, isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { loadOlder, notify, retryRecovery, stopAgent, type Timeline as TimelineState, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { ImageViewer, PictureHover } from '../conversation/Attachments'
import { ReplyActions, TimelineActionsContext, UserActions } from '../conversation/MessageActions'
import { deliver, sentOf, useConversation } from '../conversation/store'
import { ArtifactCards, ChangesCard, ElapsedLine, GroupLine, MadeCards, TodoCard, TurnStats, WorkLine } from './Cards'
import { foldAs, type Row, rowKey, turnArtifacts, turnMade } from '@aries/core/fold'
import { splitPullRequestLinks } from '@aries/core/github'
import { type DirectModelTarget, formatModelDisplay, modelDisplayParts, splitModelMentions } from '@aries/core/mentions'
import { LiveRow } from './Live'
import { Markdown, PullRequestChip } from './Markdown'
import { NoteLayer, SentNotes } from './Notes'
import { findPictures, picturesKey, toggleThought, useTimelineUi } from './store'
import { chatTime, CONTEXT_MARK, gist, quotePieces, retryWords, sentAt, splitNotes } from '@aries/core/text'
import { ToolGlyph, ToolRow } from './ToolRow'
import './timeline.css'
import { WorkingMark } from '@/features/shell/Mark'
import { Mark } from '../composer/marks'

/** The pictures' and files' names in a sent message, `[name.png]`, where their chips stood. */
export function segments(text: string): ({ text: string } | { chip: string })[] {
  const out: ({ text: string } | { chip: string })[] = []
  const re = /\[([^[\]\n]{1,160})\]/g
  let at = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]
    if (!/\.[A-Za-z0-9]{1,8}$/.test(name) || name.trim() !== name) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ chip: name })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

export const isImageName = (name: string): boolean => /\.(png|jpe?g|gif|webp|heic|heif|bmp|tiff|avif)$/i.test(name)

/** A chip's name, its middle cut when long. */
const chipName = (name: string): string => {
  const chars = Array.from(name)
  return chars.length <= 24 ? name : `${chars.slice(0, 14).join('')}…${chars.slice(-9).join('')}`
}

/**
 * An attachment's chip in a sent message, as the composer's: its thumbnail (a file's glyph) and its name; a picture's
 * opens large. The preview over it shows `big`, the picture whole: the small copy is blurred at that size.
 */
function SentChip({ name, thumb, big, onOpen }: { name: string; thumb?: string; big?: string; onOpen: () => void }) {
  return (
    <PictureHover url={big ?? thumb} name={chipName(name)}>
      <span className="mr-[5px] ml-px inline-block align-middle">
        <span
          role={thumb ? 'button' : undefined}
          onClick={thumb ? onOpen : undefined}
          title={thumb ? undefined : name}
          className={cn(
            'inline-flex h-[22px] -translate-y-px items-center gap-[5px] rounded-md border border-primary/35 bg-background pr-[7px] pl-1 align-middle',
            thumb && 'hover:border-primary',
          )}
        >
          {thumb ? (
            <img src={thumb} alt="" className="size-4 rounded-[3px] object-cover" />
          ) : isImageName(name) ? (
            <ImageIcon className="size-[13px] text-muted-foreground" />
          ) : (
            <File className="size-[13px] text-muted-foreground" />
          )}
          <span className="truncate text-[12px] text-foreground">{chipName(name)}</span>
        </span>
      </span>
    </PictureHover>
  )
}

/** A subtle inline brand pill for a sent `@Provider:model` mention inside a user bubble. */
function SentModelChip({ mention }: { mention: DirectModelTarget }) {
  const providers = useApp((s) => s.providers)
  const parts = modelDisplayParts(mention.provider, mention.model, providers)
  return (
    <span
      title={parts.full}
      data-testid="sent-model-chip"
      className="mx-0.5 inline-flex h-[21px] -translate-y-px items-center gap-[5px] rounded-full border border-current/15 bg-current/[0.07] pr-2 pl-1.5 align-middle text-[12.5px] leading-none text-inherit"
    >
      <Mark provider={parts.providerId} size={14} />
      <span className="font-medium tracking-[-0.005em]">{parts.primary}</span>
      {parts.secondary && (
        <>
          <span className="opacity-45">·</span>
          <span className="opacity-75">{parts.secondary}</span>
        </>
      )}
    </span>
  )
}

/** A message's time, shown always when Customize › Show times is on (else among its actions, under the pointer). */
function MessageTime({ at }: { at?: string }) {
  const time = sentAt(at)
  return time ? (
    <span className="msg-time pt-0.5 text-[11px] text-(--fg-faint) tabular-nums select-none">{time}</span>
  ) : null
}

function parseDeliveryHeadline(firstLine: string): { title: string; status?: 'completed' | 'failed' | 'canceled' } {
  const single = /^Worker result:\s*(.+?)\s*\([^,]+,\s*(completed|failed|canceled)\)\s*$/i.exec(firstLine)
  if (single) {
    return {
      title: tf('Worker result · {}', single[1].trim()),
      status: single[2].toLowerCase() as 'completed' | 'failed' | 'canceled',
    }
  }
  const multi = /^Coalesced results from (\d+) workers$/i.exec(firstLine)
  if (multi) {
    return { title: tf('{} worker results delivered', Number(multi[1])) }
  }
  return { title: firstLine || t('Worker results delivered') }
}

function OrchestrationDeliveryRow({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const [orchOpen, setOrchOpen] = useState(false)
  const firstLine = item.text.split('\n')[0] || ''
  const hasMore = item.text.includes('\n')
  const parsed = parseDeliveryHeadline(firstLine)
  const statusLabel =
    parsed.status === 'completed'
      ? t('Completed')
      : parsed.status === 'failed'
        ? t('Failed')
        : parsed.status === 'canceled'
          ? t('Stopped')
          : null
  const content = (
    <>
      <Users className="size-3.5 shrink-0 text-primary" />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground/85" title={firstLine}>
        {parsed.title}
      </span>
      {statusLabel && (
        <span
          className={cn(
            'shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium',
            parsed.status === 'completed'
              ? 'bg-(--dot-success)/12 text-(--dot-success)'
              : parsed.status === 'failed'
                ? 'bg-(--danger)/12 text-(--danger)'
                : 'bg-muted text-muted-foreground',
          )}
        >
          {statusLabel}
        </span>
      )}
      {hasMore && <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', orchOpen && 'rotate-180')} />}
    </>
  )
  return (
    <div className="my-1" data-testid="orchestration-delivery">
      {hasMore ? (
        <button
          type="button"
          onClick={() => setOrchOpen(!orchOpen)}
          className="flex w-full items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-left text-[12px] text-muted-foreground hover:bg-muted/70"
        >
          {content}
        </button>
      ) : (
        <div className="flex w-full items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-left text-[12px] text-muted-foreground">
          {content}
        </div>
      )}
      {orchOpen && hasMore && (
        <div className="mt-1 rounded-lg border border-border/50 bg-muted/25 px-3 py-2 text-[12px] whitespace-pre-wrap text-muted-foreground">
          {item.text}
        </div>
      )}
    </div>
  )
}

function UserRow({ item, cwd, agentId }: { item: Extract<Item, { kind: 'user' }>; cwd: string; agentId: string }) {
  // What it carried: kept when it was sent from here, else found in the agents' records on this Mac.
  const sent = useConversation(() => sentOf(item))
  const found = useTimelineUi((s) => s.pictures[picturesKey(item.messageId, item.text)])
  const providers = useApp((s) => s.providers)
  const [shown, setShown] = useState<string | null>(null)
  const [notes, rest] = splitNotes(item.text)
  const at = rest.indexOf(CONTEXT_MARK)
  const body = at >= 0 ? rest.slice(0, at).trimEnd() : rest
  const parts = segments(body)
  const named = parts.filter((p) => 'chip' in p && isImageName(p.chip)).length
  const pictures = sent?.thumbs.length ? sent.thumbs : (found ?? [])
  // The pictures whole: kept in this run, else (after a restart, or sent elsewhere) read from disk.
  const whole = sent?.images.length ? sent.images : found?.length ? found : pictures
  useEffect(() => {
    if (!sent?.images.length && (named > 0 || item.images?.length || sent?.thumbs.length)) {
      findPictures(cwd, agentId, item.messageId, item.text)
    }
  }, [sent, named, cwd, agentId, item.messageId, item.text, item.images])
  // The pictures the text names show as chips where it names them; the rest (sent from a phone) as chips after it,
  // by the names they were sent with.
  const unnamed = pictures.slice(named)
  const unnamedNames = unnamed.map((_, i) => item.images?.[named + i] ?? `image-${named + i + 1}.png`)
  let picture = 0
  return (
    <div className="flex flex-col items-end" data-prompt="" data-testid="user-message">
      <div className="flex max-w-[82%] flex-col items-end gap-1.5">
        {notes.length > 0 && <SentNotes notes={notes} />}
        {!body.trim() && unnamed.length > 0 && (
          <div className="user-bubble rounded-(--bubble-radius) bg-(--bubble) px-[14px] py-[9px] text-(length:--message-size) leading-[calc(var(--message-leading)-0.13)] text-(--bubble-fg)">
            {unnamed.map((url, i) => (
              <SentChip
                key={`p${i}`}
                name={unnamedNames[i]}
                thumb={url}
                big={whole[named + i]}
                onOpen={() => setShown(whole[named + i] ?? url)}
              />
            ))}
          </div>
        )}
        {body.trim() && (
          <div className="group/user flex flex-col items-end gap-1">
            <div className="user-bubble selectable rounded-(--bubble-radius) bg-(--bubble) px-[14px] py-[9px] text-(length:--message-size) leading-[calc(var(--message-leading)-0.13)] whitespace-pre-wrap break-words text-(--bubble-fg)">
              {parts.map((p, i) => {
                if ('text' in p) {
                  return splitPullRequestLinks(p.text).map((part, j) =>
                    'text' in part ? (
                      splitModelMentions(part.text, providers).map((seg, k) =>
                        'text' in seg ? (
                          <span key={`${i}-${j}-${k}`}>{seg.text}</span>
                        ) : (
                          <SentModelChip key={`${i}-${j}-${k}`} mention={seg.mention} />
                        ),
                      )
                    ) : (
                      <PullRequestChip key={`${i}-${j}`} pr={part.pr} agentId={agentId} onBubble />
                    ),
                  )
                }
                const thumb = isImageName(p.chip) ? pictures[picture++] : undefined
                const big = thumb ? (whole[picture - 1] ?? thumb) : undefined
                return <SentChip key={i} name={p.chip} thumb={thumb} big={big} onOpen={() => big && setShown(big)} />
              })}
              {unnamed.length > 0 && ' '}
              {unnamed.map((url, i) => (
                <SentChip
                  key={`p${i}`}
                  name={unnamedNames[i]}
                  thumb={url}
                  big={whole[named + i]}
                  onOpen={() => setShown(whole[named + i] ?? url)}
                />
              ))}
              {/* Files sent from here the text does not name: their chips after it. */}
              {sent?.files
                .filter((name) => !parts.some((p) => 'chip' in p && p.chip === name))
                .map((name, i) => (
                  <SentChip key={`f${i}`} name={name} onOpen={() => {}} />
                ))}
            </div>
            <UserActions item={item} />
          </div>
        )}
        <MessageTime at={item.at} />
      </div>
      <ImageViewer url={shown} onClose={() => setShown(null)} />
    </div>
  )
}

/** A quote of a reply, a copy button at its corner under the pointer that copies its words alone. */
function QuoteWithCopy({ markdown, words }: { markdown: string; words: string }) {
  return (
    <div className="group/quote relative">
      <div className="pr-8">
        <Markdown text={markdown} />
      </div>
      <button
        type="button"
        aria-label={t('Copy quote')}
        title={t('Copy quote')}
        onClick={() => {
          void navigator.clipboard.writeText(words)
          notify(t('Copied'))
        }}
        className="absolute -top-0.5 right-0 flex size-7 items-center justify-center rounded-md bg-background text-muted-foreground opacity-0 group-hover/quote:opacity-100 hover:bg-(--hl)"
        data-find-skip=""
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  )
}

function AssistantRow({
  item,
  index,
  items,
  streaming,
  turnEnd,
  turnLive,
  turnTook,
  live,
}: {
  item: Extract<Item, { kind: 'assistant' }>
  index: number
  items: Item[]
  streaming: boolean
  turnEnd: boolean
  /** Its turn still goes on: what it took is not said yet. */
  turnLive: boolean
  /** Present when total turn duration was not already placed on a top work/group/elapsed row. */
  turnTook?: number
  /** The agent, while its turn runs and these are its last words: the live line in the actions' row. */
  live?: Agent
}) {
  const me = useRef<HTMLDivElement>(null)
  // Written, a reply with quotes in it shows each quote apart, with a copy button of its own.
  const pieces = useMemo(() => (streaming ? [] : quotePieces(item.text)), [streaming, item.text])
  const quoted = pieces.some((p) => p.quoted !== undefined)
  return (
    <div ref={me} className="group/reply relative font-(family-name:--read-font)" data-testid="assistant-message">
      {quoted ? (
        <div className="flex flex-col gap-3">
          {pieces.map((p, i) =>
            p.quoted !== undefined ? (
              <QuoteWithCopy key={i} markdown={p.markdown} words={p.quoted} />
            ) : (
              <Markdown key={i} text={p.markdown} />
            ),
          )}
        </div>
      ) : (
        <Markdown text={item.text} />
      )}
      {turnEnd ? (
        // A turn's last reply: its time (when times are shown) with what the
        // turn took beside it (pressed, its trace); below, the actions under
        // the pointer, or the live line while the turn runs. The first line
        // holds its height while the turn runs (what it took comes at its
        // end), so nothing moves then (#257).
        <div className="select-none" data-find-skip="">
          <div className="flex min-h-[22px] items-center gap-2">
            <MessageTime at={item.at} />
            {!turnLive && <TurnStats items={items} reply={index} showDuration={turnTook !== undefined} />}
          </div>
          {live ? (
            <div className="flex items-center">
              <LiveRow agent={live} items={items} inline />
            </div>
          ) : (
            <ReplyActions text={item.text} at={item.at} shown={!streaming} root={me} />
          )}
        </div>
      ) : (
        <MessageTime at={item.at} />
      )}
    </div>
  )
}

/** The agent's thinking, one line as a call is: its glyph, "Thinking · its first words", a chevron; pressed, all of it under. */
function ReasoningRow({ item, live }: { item: Extract<Item, { kind: 'reasoning' }>; live: boolean }) {
  const key = Array.from(item.text).slice(0, 80).join('')
  const open = useTimelineUi((s) => !!s.openThoughts[key])
  if (!item.text.trim()) return null
  return (
    <div data-find-skip="">
      <button
        type="button"
        aria-label={t('Thinking')}
        onClick={() => toggleThought(key)}
        className="-mx-2 flex min-h-[30px] w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left select-none hover:bg-(--hl)"
      >
        <ToolGlyph kind="thinking" />
        <span className={cn('shrink-0 text-[12px] text-muted-foreground', live && 'shimmer-text')}>
          {live ? t('Thinking…') : t('Thinking')}
        </span>
        <span className="size-[3px] shrink-0 rounded-full bg-(--fg-faint)" />
        <span className="min-w-0 flex-1 truncate text-[12px] text-(--fg-faint)">{gist(item.text, live)}</span>
        <ChevronDown
          className={cn('size-[13px] shrink-0 text-(--fg-faint) transition-transform', open && 'rotate-180')}
        />
      </button>
      {open && (
        <div className="selectable pt-0.5 pb-1 pl-[30px] text-[13px] leading-[19px] whitespace-pre-wrap text-muted-foreground">
          {item.text.trim()}
        </div>
      )}
    </div>
  )
}

/** Centered provider-segment divider emitted when handing off in place or into a clean conversation. */
function HandoffRow({ item }: { item: Extract<Item, { kind: 'handoff' }> }) {
  const [open, setOpen] = useState(false)
  const providers = useApp((s) => s.providers)
  const labelOf = (provider: string, model?: string) => formatModelDisplay(provider, model, providers)
  return (
    <div className="my-2 flex flex-col items-center gap-1.5 select-none" data-testid="handoff-divider">
      <div className="flex w-full items-center gap-2">
        <span className="h-px flex-1 bg-border/70" />
        <button
          type="button"
          onClick={() => item.summary && setOpen(!open)}
          className={cn(
            'flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 py-1 text-[11.5px] text-muted-foreground',
            item.summary && 'hover:border-primary/40 hover:text-foreground',
          )}
        >
          {item.fromProvider && <Mark provider={item.fromProvider} size={15} />}
          <span className="max-w-44 truncate">{labelOf(item.fromProvider, item.fromModel)}</span>
          <ArrowRight className="size-3 shrink-0 text-primary" />
          <Mark provider={item.toProvider} size={15} />
          <span className="max-w-44 truncate font-medium text-foreground">
            {labelOf(item.toProvider, item.toModel)}
          </span>
          {item.summary && <ChevronDown className={cn('size-3 shrink-0 transition-transform', open && 'rotate-180')} />}
        </button>
        <span className="h-px flex-1 bg-border/70" />
      </div>
      {open && item.summary && (
        <div className="selectable w-full rounded-lg border border-border/60 bg-muted/30 px-3 py-2 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap text-muted-foreground">
          {item.summary}
        </div>
      )}
    </div>
  )
}

/** Whether the turn containing the latest error already executed tools or produced partial text. */
function turnHasProgress(items: Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'user') return false
    if (it.kind === 'tool' || (it.kind === 'assistant' && it.text.trim())) return true
  }
  return false
}

/** Sends the conversation's last message again, or continues seamlessly if the turn already made progress. */
function retryOrContinue(agentId: string, items: Item[]): void {
  const agent = useApp.getState().agents[agentId]
  const behavior = agent && isRunning(agent) ? 'interrupt' : undefined
  if (turnHasProgress(items)) {
    void deliver(agentId, t('Continue'), [], [], behavior)
    return
  }
  const last = [...items]
    .reverse()
    .find(
      (i): i is Extract<Item, { kind: 'user' }> => i.kind === 'user' && i.source !== 'orchestration' && !!i.text.trim(),
    )
  if (!last) return
  void deliver(agentId, last.text, [], [], behavior)
}

function RetryButton({ tone, label = t('Retry'), onClick }: { tone: string; label?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full px-2 active:opacity-60"
      style={{ background: `color-mix(in oklab, ${tone} 12%, transparent)`, color: tone }}
    >
      <RotateCw className="size-3" />
      <span className="text-[12px] font-semibold">{label}</span>
    </button>
  )
}

interface RowProps {
  row: Row
  items: Item[]
  agentId: string
  agent?: Agent
  running: boolean
  cwd: string
  readOnly: boolean
}

const RowView = memo(function RowView({ row, items, agentId, agent, running, cwd, readOnly }: RowProps) {
  switch (row.kind) {
    case 'time': {
      const label = chatTime(row.at, undefined, isZh())
      if (!label) return null
      return (
        <div
          className="py-1 text-center text-[12px] text-(--fg-faint) tabular-nums select-none"
          data-find-skip=""
          data-testid="time-divider"
        >
          {label}
        </div>
      )
    }
    case 'live':
      return agent ? <LiveRow agent={agent} items={items} /> : null
    case 'elapsed':
      return (
        <ElapsedLine
          agentId={agentId}
          items={items}
          start={row.start}
          end={row.end}
          id={row.id}
          took={row.took}
          open={row.open}
          hasThought={row.hasThought}
          live={row.live}
        />
      )
    case 'work':
      // While the agent works, the desktop says what it does at the conversation's end instead.
      return row.group.live ? null : <WorkLine agentId={agentId} items={items} group={row.group} />
    case 'group':
      return <GroupLine agentId={agentId} items={items} group={row.group} />
    case 'changes':
      return <ChangesCard items={items} start={row.start} end={row.end} />
    case 'made':
      return <MadeCards paths={turnMade(items, row.start, row.end, cwd)} />
    case 'artifacts':
      return <ArtifactCards items={turnArtifacts(items, row.start, row.end, cwd)} />
  }
  const item = items[row.index]
  if (!item) return null
  const last = row.index === items.length - 1
  switch (item.kind) {
    case 'user':
      return item.source === 'orchestration' ? (
        <OrchestrationDeliveryRow item={item} />
      ) : (
        <UserRow item={item} cwd={cwd} agentId={agentId} />
      )
    case 'assistant': {
      const turnLive = running && !items.slice(row.index + 1).some((i) => i.kind === 'user')
      return (
        <AssistantRow
          item={item}
          index={row.index}
          items={items}
          streaming={running && last}
          turnEnd={row.turnEnd}
          turnLive={turnLive}
          turnTook={row.turnTook}
          live={running && !readOnly && last && row.turnEnd && agent ? agent : undefined}
        />
      )
    }
    case 'reasoning':
      return <ReasoningRow item={item} live={running && last} />
    case 'tool':
      return <ToolRow tool={item} />
    case 'todo': {
      const turnLive = running && !items.slice(row.index + 1).some((i) => i.kind === 'user')
      return <TodoCard lines={item.lines} running={turnLive} />
    }
    case 'error':
      // A line where the reply would be: the mark says it failed, the words say why, quietly.
      return (
        <div className="flex min-h-[26px] items-center gap-2">
          <CircleAlert className="size-3.5 shrink-0 text-(--danger)" />
          <span className="selectable flex-1 text-[12px] leading-[19px] whitespace-pre-wrap break-words text-muted-foreground">
            {item.message}
          </span>
          {last && !running && !readOnly && (
            <RetryButton
              tone="var(--danger)"
              label={turnHasProgress(items) ? t('Continue') : t('Retry')}
              onClick={() => retryOrContinue(agentId, items)}
            />
          )}
        </div>
      )
    case 'retry': {
      const hostActive = running && last && item.source === 'aries'
      const hostWaiting = hostActive && !item.resuming
      return (
        <div className="flex min-h-[34px] items-center gap-2 rounded-lg bg-(--warn)/8 px-3 py-1 select-none">
          <RotateCw className={cn('size-3.5 shrink-0 text-(--warn)', running && last && 'animate-spin')} />
          <span className="flex-1 text-[12px] text-(--warn)">{retryWords(item, running && last)}</span>
          {last && !readOnly && hostActive && (
            <>
              {hostWaiting && (
                <RetryButton
                  tone="var(--warn)"
                  label={t('Retry now')}
                  onClick={() => {
                    void retryRecovery(agentId)
                  }}
                />
              )}
              <button
                type="button"
                onClick={() => stopAgent(agentId)}
                className="flex h-6 shrink-0 items-center rounded-full px-2 text-[12px] font-medium text-muted-foreground hover:bg-(--hl) hover:text-foreground"
              >
                {t('Stop')}
              </button>
            </>
          )}
          {last && !readOnly && !hostActive && (
            <RetryButton tone="var(--warn)" onClick={() => retryOrContinue(agentId, items)} />
          )}
        </div>
      )
    }
    case 'notice':
      return <p className="text-center text-[12px] text-(--fg-faint) select-none">{t(item.message)}</p>
    case 'handoff':
      return <HandoffRow item={item} />
  }
})

/** How close to the end counts as being at it. */
const STICK_PX = 40
/** How long a turn seen to end stays as it ran (its steps, before its cards), so the eye sees it fold. */
const SETTLE_MS = 700

const NO_FOLDS: Record<string, boolean> = {}

export function Timeline({
  agentId,
  timeline,
  running,
  footer,
  scrollRef,
  onFarFromEnd,
  readOnly = false,
  dockedTodos = false,
}: {
  agentId: string
  timeline: TimelineState | undefined
  running: boolean
  footer?: React.ReactNode
  /** The scrolling element, for find and the rail. */
  scrollRef?: React.RefObject<HTMLDivElement | null>
  /** Told when the end goes more than a screen away, and when it comes back. */
  onFarFromEnd?: (far: boolean) => void
  /** A sub-agent's: older rows are not paged in, nothing is said live. */
  readOnly?: boolean
  /** True when the active (incomplete) task list is pinned above the composer. */
  dockedTodos?: boolean
}) {
  const own = useRef<HTMLDivElement>(null)
  const scroller = scrollRef ?? own
  const body = useRef<HTMLDivElement>(null)
  const ctx = useContext(TimelineActionsContext)
  const far = useRef(false)
  const atEnd = useRef(true)
  // Kept while older rows are put above, so what is on screen stays put.
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const items = timeline?.items ?? []
  const agent = useApp((s) => s.agents[agentId])
  const dir = useApp((s) => (agent?.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined))
  const cwd = dir ?? agent?.cwd ?? ''
  const display = useSettings((s) => s.toolCalls ?? 'quiet')
  const folds = useTimelineUi((s) => s.folds[agentId] ?? NO_FOLDS)
  const goTo = useTimelineUi((s) => (s.goTo?.agentId === agentId ? s.goTo : null))

  // A turn just ended stays a moment as it ran, then folds.
  const [settling, setSettling] = useState(false)
  const wasRunning = useRef(running)
  useEffect(() => {
    const was = wasRunning.current
    wasRunning.current = running
    if (was && !running) {
      setSettling(true)
      const timer = setTimeout(() => setSettling(false), SETTLE_MS)
      return () => clearTimeout(timer)
    }
    if (running) setSettling(false)
  }, [running])

  const rows = useMemo(() => {
    const list = foldAs(items, running || settling, folds, display, { dockedTodos })
    // The live line under the turn's last words stands in their actions' row (see AssistantRow), not a row of its
    // own: when the turn ends the actions take its place, and nothing under the reply goes away.
    const tail = list[list.length - 1]
    const inReply = tail?.kind === 'item' && tail.turnEnd && items[tail.index]?.kind === 'assistant'
    if (running && !readOnly && !inReply) list.push({ kind: 'live' })
    return list
  }, [items, running, settling, folds, display, readOnly, dockedTodos])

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

  // The rail asked for a message.
  useEffect(() => {
    if (!goTo) return
    const el = scroller.current?.querySelector<HTMLElement>(`[data-row="${goTo.index}"]`)
    if (el && scroller.current) scroller.current.scrollTo({ top: el.offsetTop - 16, behavior: 'smooth' })
  }, [goTo, scroller])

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

  const loading = !!timeline?.loading && items.length === 0

  return (
    <div
      ref={scroller}
      onScroll={onScroll}
      className="timeline scroll-thin relative flex-1 overflow-y-auto"
      data-testid="timeline"
    >
      {timeline?.loadingOlder && (
        <div className="sticky top-2 z-10 flex h-0 justify-center">
          <WorkingMark className="size-5" />
        </div>
      )}
      {loading && (
        <div className="flex h-full items-center justify-center pb-24">
          <WorkingMark className="size-6" />
        </div>
      )}
      {timeline?.error && items.length === 0 && (
        <p className="py-16 text-center text-[12px] text-(--danger)">{timeline.error}</p>
      )}
      <div ref={body} className="rail-gutter relative mx-auto w-full max-w-(--content-width) pt-4 pb-4">
        {rows.map((row, i) => {
          const prev = rows[i - 1]
          const kind = row.kind === 'item' ? items[row.index]?.kind : undefined
          const step =
            row.kind === 'group' ||
            row.kind === 'work' ||
            row.kind === 'elapsed' ||
            kind === 'tool' ||
            kind === 'reasoning'
          const grouped = row.kind === 'item' && row.grouped
          return (
            <div
              key={rowKey(row)}
              data-row={row.kind === 'item' ? row.index : undefined}
              className={cn(
                'relative px-6',
                step
                  ? row.kind === 'elapsed' || (display === 'quiet' && row.kind === 'group')
                    ? 'py-1'
                    : 'py-px'
                  : 'py-0.5',
                row.kind === 'time' && i > 0 && 'pt-4',
                kind === 'user' && row.kind === 'item' && row.index > 0 && prev?.kind !== 'time' && 'pt-5',
                grouped && 'pl-12',
              )}
            >
              {/* Under an opened line, a turn's steps hang off a thread down its left. */}
              {grouped && <span className="absolute inset-y-0 left-[30px] w-px bg-border" />}
              <RowView
                row={row}
                items={items}
                agentId={agentId}
                agent={agent}
                running={running}
                cwd={cwd}
                readOnly={readOnly}
              />
            </div>
          )
        })}
        {footer}
        {/* Words chosen in the replies, across the steps between them too: a note on them. */}
        {ctx && !ctx.readOnly && <NoteLayer agentId={ctx.agentId} root={body} />}
      </div>
    </div>
  )
}
