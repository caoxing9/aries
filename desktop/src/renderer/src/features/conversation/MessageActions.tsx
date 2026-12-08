import {
  ArrowRightLeft,
  Copy,
  FileText,
  GitBranch,
  MessageSquareShare,
  MoreHorizontal,
  Pencil,
  RotateCw,
  TextQuote,
  Undo2,
} from 'lucide-react'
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
import { chosenIn } from '../timeline/Notes'
import { messageWords, sentAt } from '@aries/core/text'
import { type RewindMode, rewindModes } from '@aries/core/conversation'
import { putMessageBack } from '../composer/actions'
import { openAskAnotherModelDialog, openHandoffDialog } from '../orchestration'
import { editFrom, fork, rewind } from './store'

/** What the rows of a conversation may do: none in a sub-agent's, read-only one. */
export interface TimelineActions {
  agentId: string
  readOnly: boolean
  /** Puts the composer's caret back (after Quote, Edit). */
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

/** Words as a quote at the composer's start ("Attach as context"); `source`, a line over it (where they are from). */
export function quoteInComposer(agentId: string, words: string, source?: string): void {
  const body = words.replace(/^\n+|\s+$/g, '')
  if (!body.trim()) return
  // A fenced block (a diff) goes as it is.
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

/** One of a message's actions: a glyph, named under the pointer; lit (the accent) when it acts on words chosen. */
function Action({
  label,
  onClick,
  lit,
  children,
}: {
  label: string
  onClick: () => void
  lit?: boolean
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          // Words chosen stay chosen: Quote takes them.
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClick}
          className={cn(
            'flex size-[26px] items-center justify-center rounded-md hover:bg-(--hl) [&_svg]:size-3.5',
            lit ? 'text-primary' : 'text-muted-foreground',
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent className="border bg-background px-2 py-[3px] text-[11px] text-foreground [&>span]:hidden">
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Under a user message, while the pointer is on it (as T3 Code's): when it
 * was sent, edit it (the conversation goes back to before it, its words in
 * the composer), copy it, and the rewinds in its menu.
 */
export function UserActions({ item }: { item: Extract<Item, { kind: 'user' }> }) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  const [menu, setMenu] = useState(false)
  const modes = agent ? rewindModes(agent.provider) : []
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
      {at && <span className="hover-time mr-1 text-[11px] text-(--fg-faint) tabular-nums">{at}</span>}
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
      {ctx && !ctx.readOnly && agent && words.trim() && (
        <Action
          label={t('Ask another model…')}
          onClick={() => openAskAnotherModelDialog(agent, words, t('Attached message'))}
        >
          <MessageSquareShare />
        </Action>
      )}
      {canRewind && (
        <DropdownMenu onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('Message actions')}
              className="flex size-[26px] items-center justify-center rounded-md text-muted-foreground hover:bg-(--hl) data-[state=open]:bg-(--hl)"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-56">
            <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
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

/**
 * Under a written reply, while the pointer is on it (as T3 Code's): copy
 * it, fork the conversation, quote it (or the words chosen in it) in the
 * next message, and when it was written.
 */
export function ReplyActions({
  text,
  at,
  shown,
  root,
  inline = false,
  flushLeft = true,
  extra,
}: {
  text: string
  at?: string
  shown: boolean
  root: RefObject<HTMLElement | null>
  /** Embedded inside the single-row TurnFooter (no extra top margin). */
  inline?: boolean
  /** Negative left margin so the first icon aligns with the reply text edge. */
  flushLeft?: boolean
  /** Optional hover-only suffix (e.g. brief duration or trace button). */
  extra?: React.ReactNode
}) {
  const ctx = useContext(TimelineActionsContext)
  const agent = useApp((s) => (ctx ? s.agents[ctx.agentId] : undefined))
  // Words chosen in the reply: Quote takes those (lit while they are).
  const [chosen, setChosen] = useState<string | null>(null)
  useEffect(() => {
    const look = () => {
      const el = root.current
      setChosen(el ? (chosenIn(el)?.words ?? null) : null)
    }
    document.addEventListener('selectionchange', look)
    return () => document.removeEventListener('selectionchange', look)
  }, [root])
  const time = sentAt(at)
  return (
    <div
      className={cn(
        'flex h-7 items-center gap-0.5 opacity-0 transition-opacity',
        !inline && 'mt-0.5',
        flushLeft && '-ml-1.5',
        shown && 'group-hover/reply:opacity-100 focus-within:opacity-100',
        !shown && 'pointer-events-none',
      )}
    >
      <Action label={t('Copy message')} onClick={() => copy(text)}>
        <Copy />
      </Action>
      {ctx && !ctx.readOnly && agent && (
        <>
          <Action label={t('Fork conversation')} onClick={() => void fork(agent)}>
            <GitBranch />
          </Action>
          <Action
            label={t('Ask another model…')}
            lit={!!chosen}
            onClick={() => openAskAnotherModelDialog(agent, chosen ?? text, agent.model || agent.provider)}
          >
            <MessageSquareShare />
          </Action>
          <Action
            label={t('Implement in clean conversation…')}
            onClick={() => openHandoffDialog(agent, undefined, undefined, 'new_conversation', chosen ?? text)}
          >
            <ArrowRightLeft />
          </Action>
          <Action
            label={t('Quote in a message')}
            lit={!!chosen}
            onClick={() => {
              quoteInComposer(agent.id, chosen ?? text)
              ctx.focusComposer?.()
            }}
          >
            <TextQuote />
          </Action>
        </>
      )}
      {time && <span className="hover-time ml-1 text-[11px] text-(--fg-faint) tabular-nums">{time}</span>}
      {extra}
    </div>
  )
}
