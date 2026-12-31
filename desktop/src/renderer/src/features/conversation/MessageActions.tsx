import { Copy, FileText, GitBranch, MoreHorizontal, Pencil, RotateCw, TextQuote, Undo2 } from 'lucide-react'
import { createContext, type RefObject, useContext, useEffect, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t } from '@/i18n'
import { isRunning } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { cn } from '@/lib/utils'
import { notify, setDraft, useApp } from '@/store/app'
import { messageWords, sentAt } from '@aries/core/text'
import { type RewindMode, rewindModes } from '@aries/core/conversation'
import { putMessageBack } from '../composer/actions'
import { editFrom, fork, rewind } from './store'

export interface TimelineActions {
  agentId: string
  readOnly: boolean
  focusComposer?: () => void
}

export const TimelineActionsContext = createContext<TimelineActions | null>(null)

const MODES: Record<RewindMode, { label: string; icon: React.ReactNode }> = {
  conversation: { label: 'Conversation only', icon: <Undo2 /> },
  files: { label: 'Files only', icon: <FileText /> },
  both: { label: 'Conversation and files', icon: <RotateCw /> },
}

function addToDraft(agentId: string, text: string, first = false): void {
  const draft = useApp.getState().drafts[agentId] ?? ''
  if (!draft.trim()) setDraft(agentId, text)
  else setDraft(agentId, first ? `${text}\n\n${draft.trimStart()}` : `${draft.trimEnd()}\n\n${text}`)
}

export function quoteInComposer(agentId: string, words: string, source?: string): void {
  const body = words.replace(/^\n+|\s+$/g, '')
  if (!body.trim()) return
  const quote = body.startsWith('```')
    ? body
    : body
        .split('\n')
        .map((l) => (l ? `> ${l}` : '>'))
        .join('\n')
  addToDraft(agentId, source ? `${source}\n${quote}` : quote, true)
}

const copy = (text: string) => {
  void navigator.clipboard.writeText(text)
  notify(t('Copied'))
}

const selectionListeners = new Set<() => void>()

function handleSelectionChange(): void {
  for (const listener of [...selectionListeners]) listener()
}

export function subscribeSelectionChange(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  if (selectionListeners.size === 0) {
    document.addEventListener('selectionchange', handleSelectionChange)
  }
  selectionListeners.add(listener)
  return () => {
    selectionListeners.delete(listener)
    if (selectionListeners.size === 0) {
      document.removeEventListener('selectionchange', handleSelectionChange)
    }
  }
}

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
])

function fragmentText(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? ''
  if (node.nodeType === 1) {
    const el = node as HTMLElement
    if (el.hasAttribute('data-find-skip') || el.classList.contains('select-none')) return ''
    if (el.tagName === 'BR') return '\n'
  }
  let out = ''
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const piece = fragmentText(child)
    if (!piece) continue
    const isBlock = child.nodeType === 1 && BLOCK_TAGS.has((child as HTMLElement).tagName)
    if (isBlock && out && !out.endsWith('\n')) out += '\n'
    out += piece
    if (isBlock && !out.endsWith('\n')) out += '\n'
  }
  return out
}

function hasTextOutside(range: Range, rootBounds: Range): boolean {
  if (range.compareBoundaryPoints(Range.START_TO_START, rootBounds) < 0) {
    const before = document.createRange()
    before.setStart(range.startContainer, range.startOffset)
    before.setEnd(rootBounds.startContainer, rootBounds.startOffset)
    if (fragmentText(before.cloneContents()).trim()) return true
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, rootBounds) > 0) {
    const after = document.createRange()
    after.setStart(rootBounds.endContainer, rootBounds.endOffset)
    after.setEnd(range.endContainer, range.endOffset)
    if (fragmentText(after.cloneContents()).trim()) return true
  }
  return false
}

export function selectedTextIn(root: HTMLElement | null): string | null {
  if (!root || typeof window === 'undefined') return null
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!range.intersectsNode(root)) return null
  if (root.contains(range.commonAncestorContainer)) {
    const words = sel.toString().trim()
    return words || null
  }
  const rootBounds = document.createRange()
  rootBounds.selectNodeContents(root)
  const clipped = rootBounds.cloneRange()
  if (range.compareBoundaryPoints(Range.START_TO_START, rootBounds) > 0) {
    clipped.setStart(range.startContainer, range.startOffset)
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, rootBounds) < 0) {
    clipped.setEnd(range.endContainer, range.endOffset)
  }
  if (clipped.collapsed) return null
  const inside = fragmentText(clipped.cloneContents()).trim()
  if (!inside) return null
  if (!hasTextOutside(range, rootBounds)) {
    const words = sel.toString().trim()
    if (words) return words
  }
  return inside
}

function Action({
  label,
  onClick,
  onMouseDown,
  lit,
  children,
}: {
  label: string
  onClick: () => void
  onMouseDown?: () => void
  lit?: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          onMouseDown={(e) => {
            e.preventDefault()
            onMouseDown?.()
          }}
          onClick={onClick}
          className={cn(
            'flex size-[26px] items-center justify-center rounded-md hover:bg-(--hl) [&_svg]:size-(--icon-sm)',
            lit ? 'text-primary' : 'text-muted-foreground',
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent className="border bg-background px-2 py-[3px] text-2xs text-foreground [&>span]:hidden">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function UserActions({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  const providers = useApp((s) => s.providers)
  const [menu, setMenu] = useState(false)
  const modes = agent ? rewindModes(agent.provider, providers) : []
  const canRewind = !!ctx && !ctx.readOnly && !!agent && !!item.messageId && modes.length > 0
  const words = messageWords(item.text)
  const at = sentAt(item.at)
  return (
    <div
      className={cn(
        '-mr-1.5 flex h-7 items-center gap-0.5 opacity-0 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100 select-none',
        menu && 'opacity-100',
      )}
      data-find-skip=""
    >
      {at && <span className="hover-time mr-1 text-2xs text-(--fg-faint) tabular-nums">{at}</span>}
      {canRewind && modes.includes('conversation') && (
        <Action
          label={t('Edit message')}
          onClick={() => {
            if (!agent) return
            if (isRunning(agent)) {
              notify(t('The agent is working: stop it first'))
              return
            }
            void editFrom(agent, item, (m) => putMessageBack(agent.id, m)).finally(() => ctx?.focusComposer?.())
          }}
        >
          <Pencil />
        </Action>
      )}
      <Action label={t('Copy message')} onClick={() => copy(words)}>
        <Copy />
      </Action>
      {canRewind && (
        <DropdownMenu onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('Message actions')}
              className="flex size-[26px] items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl) data-[state=open]:bg-(--hl)"
            >
              <MoreHorizontal className="size-(--icon-sm)" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuLabel className="text-2xs font-medium text-muted-foreground">
              {t('Rewind to here')}
            </DropdownMenuLabel>
            {modes.map((mode) => (
              <DropdownMenuItem
                key={mode}
                onSelect={() => {
                  if (!agent || !item.messageId) return
                  if (isRunning(agent)) {
                    notify(t('The agent is working: stop it first'))
                    return
                  }
                  void rewind(agent.id, item.messageId, mode)
                }}
              >
                {MODES[mode].icon}
                {t(MODES[mode].label)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}

export function ReplyActions({
  text,
  at,
  shown,
  root,
  inline = false,
  flushLeft = true,
  details,
  extra,
}: {
  text: string
  at?: string
  shown: boolean
  root: RefObject<HTMLElement | null>
  inline?: boolean
  flushLeft?: boolean
  details?: React.ReactNode
  extra?: React.ReactNode
}) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  const canQuote = shown && !!ctx && !ctx.readOnly && !!agent
  const [chosen, setChosen] = useState<string | null>(null)
  useEffect(() => {
    if (!canQuote) {
      setChosen(null)
      return
    }
    const update = () => {
      const next = selectedTextIn(root.current)
      setChosen((prev) => (prev === next ? prev : next))
    }
    update()
    return subscribeSelectionChange(update)
  }, [canQuote, root])
  const time = sentAt(at)
  return (
    <div
      className={cn(
        'flex h-7 items-center gap-0.5 opacity-0 transition-opacity',
        !inline && 'mt-0.5',
        flushLeft && '-ml-1.5',
        shown && 'group-hover/reply:opacity-100 focus-within:opacity-100',
        chosen && shown && 'opacity-100',
        !shown && 'pointer-events-none',
      )}
    >
      <Action label={t('Copy message')} onClick={() => copy(text)}>
        <Copy />
      </Action>
      {details}
      {ctx && !ctx.readOnly && agent && (
        <>
          <Action label={t('Fork conversation')} onClick={() => void fork(agent)}>
            <GitBranch />
          </Action>
          <Action
            label={t('Quote in a message')}
            lit={!!chosen}
            onClick={() => {
              const picked = selectedTextIn(root.current) ?? chosen
              quoteInComposer(agent.id, picked ?? text)
              ctx.focusComposer?.()
            }}
          >
            <TextQuote />
          </Action>
        </>
      )}
      {time && <span className="hover-time ml-1 text-2xs text-(--fg-faint) tabular-nums">{time}</span>}
      {extra}
    </div>
  )
}
