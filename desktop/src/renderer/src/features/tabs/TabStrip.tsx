// The workspace's tab strip: shown while there is something beside the conversation to
// switch to, a file or a diff. The conversations themselves are rows of the
// sidebar; the one last open has a tab here to come back to. Then the open
// files, the diff, a new chat being written, and "+" for a new chat.

import { FileDiff, FileText, GitPullRequest, Plus, SquarePen, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef } from 'react'
import { t } from '@/i18n'
import type { Agent, Workspace } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { cn } from '@/lib/utils'
import { agentsOfWorkspace, draftAgent, openAgent, useApp } from '@/store/app'
import { useInbox, viewKey } from '../github/store'
import { StatusDot } from '../StatusDot'
import { closeFile, fileKey, isDirty, useFiles } from '../terminal/files'
import { closePane, type Pane, samePane, showPane, usePanes } from './store'

const NONE: string[] = []

function agentStatus(agent: Agent): string {
  if (agent.pending.length) return 'needs_input'
  if (agent.status === 'running' || agent.status === 'initializing') return 'running'
  if (agent.continueAt) return 'waiting'
  if (agent.status === 'error') return 'failed'
  return agent.requiresAttention ? 'done' : ''
}

/** The conversation last open in each workspace, the one its tab leads back to. */
const lastOpen: Record<string, string> = {}

function Shell({
  on,
  onClick,
  title,
  children,
}: {
  on: boolean
  onClick: () => void
  title?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (on) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [on])
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={on}
      tabIndex={0}
      title={title}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        'no-drag flex h-[30px] max-w-[220px] min-w-[96px] shrink items-center gap-[7px] rounded-full pr-3 pl-2.5 outline-none transition-colors',
        'hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground',
        on && 'bg-primary/10 hover:bg-primary/10',
      )}
    >
      {children}
    </div>
  )
}

function Label({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span className={cn('min-w-0 shrink truncate text-[12px]', on ? 'text-foreground' : 'text-muted-foreground')}>
      {children}
    </span>
  )
}

function Close({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation()
        onClose()
      }}
      className="-mr-1.5 flex size-[18px] shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/[0.08]"
    >
      <X className="size-3" />
    </button>
  )
}

function FileTab({ cwd, path, on, onClose }: { cwd: string; path: string; on: boolean; onClose: () => void }) {
  const dirty = useFiles((s) => isDirty(s.files[fileKey(cwd, path)]))
  return (
    <Shell on={on} title={path} onClick={() => showPane(cwd, { kind: 'file', path })}>
      <FileText />
      <Label on={on}>{path.split('/').pop()}</Label>
      {dirty && <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />}
      <Close label={t('Close file')} onClose={onClose} />
    </Shell>
  )
}

function PrTab({ pane, onClose }: { pane: Extract<Pane, { kind: 'pr' }>; onClose: () => void }) {
  const cached = useInbox((s) => s.data[viewKey(pane.repo, pane.number)])
  const title = cached?.ok && typeof cached.value.title === 'string' ? cached.value.title : ''
  const label = title ? `#${pane.number} · ${title}` : `#${pane.number}`
  return (
    <Shell
      on
      title={title ? `${pane.repo}#${pane.number} — ${title}` : `${pane.repo}#${pane.number}`}
      onClick={() => {}}
    >
      <GitPullRequest />
      <Label on>{label}</Label>
      <Close label={t('Close pull request tab')} onClose={onClose} />
    </Shell>
  )
}

/** Whether the strip shows: a file open, or a file, diff, or PR shown. */
export function useHasTabs(workspace: Workspace | undefined): boolean {
  const cwd = workspace?.directory ?? ''
  const files = useFiles((s) => (s.tabs[cwd] ?? NONE).length)
  const pane = usePanes((s) => s.shown[cwd])
  return files > 0 || !!pane
}

export function TabStrip({
  workspace,
  agentId,
  drafting,
  onCloseFile,
}: {
  workspace: Workspace
  agentId?: string
  drafting: boolean
  /** A file's tab closed: the caller asks first when it has unsaved changes. */
  onCloseFile?: (path: string) => void
}) {
  const cwd = workspace.directory
  const files = useFiles((s) => s.tabs[cwd] ?? NONE)
  const pane = usePanes((s) => s.shown[cwd])
  const agents = useApp((s) => s.agents)
  if (agentId && !drafting) lastOpen[workspace.id] = agentId
  const list = agentsOfWorkspace(agents, workspace.id)
  // None open yet in this window: the workspace's newest.
  const agent = (lastOpen[workspace.id] && agents[lastOpen[workspace.id]]) || list[list.length - 1]
  const onAgent = !pane && !drafting && !!agent && agent.id === agentId
  const close = (path: string) => (onCloseFile ? onCloseFile(path) : closeFile(cwd, path))
  const diffLabel = (p: Extract<Pane, { kind: 'diff' }>) => (p.path ? p.path.split('/').pop() : t('All changes'))
  return (
    <div
      role="tablist"
      aria-label={t('Tabs')}
      className="scroll-thin flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 pr-3 pl-4 [scrollbar-width:none]"
    >
      {agent && (
        <Shell
          on={onAgent}
          title={conversationTitle(agent)}
          onClick={() => {
            closePane(cwd)
            openAgent(agent.id)
          }}
        >
          <StatusDot
            status={agentStatus(agent)}
            className={cn(!agentStatus(agent) && 'rounded-full bg-muted-foreground/45')}
          />
          <Label on={onAgent}>{conversationTitle(agent)}</Label>
        </Shell>
      )}
      {files.map((path) => (
        <FileTab
          key={path}
          cwd={cwd}
          path={path}
          on={samePane(pane, { kind: 'file', path })}
          onClose={() => close(path)}
        />
      ))}
      {pane?.kind === 'diff' && (
        <Shell on title={pane.path ?? undefined} onClick={() => {}}>
          <FileDiff />
          <Label on>{diffLabel(pane)}</Label>
          <Close label={t('Close diff')} onClose={() => closePane(cwd)} />
        </Shell>
      )}
      {pane?.kind === 'pr' && <PrTab pane={pane} onClose={() => closePane(cwd)} />}
      <div className="ml-0.5 flex shrink-0 items-center gap-1">
        {drafting && !pane && (
          <Shell on onClick={() => {}}>
            <SquarePen />
            <Label on>{t('New chat')}</Label>
          </Shell>
        )}
        <button
          type="button"
          aria-label={t('New chat')}
          title={t('New chat')}
          onClick={() => {
            closePane(cwd)
            draftAgent(workspace.id)
          }}
          className="no-drag flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/[0.06]"
        >
          <Plus className="size-4" />
        </button>
      </div>
      <div className="min-w-4 flex-1" />
    </div>
  )
}
