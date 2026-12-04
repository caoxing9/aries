// One-click cross-model diff review popover ("Review with…") and `/btw` quick prompt dialog.

import { MessageSquareDashed, ScanEye, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { t, tf, useZh } from '@/i18n'
import { type Agent, providerAvailable, type Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import {
  closeReviewDialog,
  closeSideChatDialog,
  type ReviewDialogState,
  type SideChatDialogState,
  spawnReviewWorker,
  spawnSideChat,
  useOrchestration,
} from './store'

/** Reactive selector resolving the active conversation for `workspace` (falling back to newest). */
function useActiveAgentFor(workspaceId: string, explicit?: Agent): Agent | undefined {
  return useApp((s) => {
    if (explicit && !explicit.archived) return explicit
    const open = s.view.kind === 'workspace' ? s.view.agentId : undefined
    if (open && s.agents[open]?.workspaceId === workspaceId && !s.agents[open].archived) return s.agents[open]
    let best: Agent | undefined
    for (const a of Object.values(s.agents)) {
      if (a.archived || a.parentId || a.workspaceId !== workspaceId) continue
      if (!best || a.updatedAt.localeCompare(best.updatedAt) > 0) best = a
    }
    return best
  })
}

function ProviderChoiceList({
  currentProvider,
  onPick,
}: {
  currentProvider: string
  onPick: (provider: string, model?: string) => void
}) {
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  // Put different signed-in providers first for independent second-opinion reviews.
  const ordered = [
    ...providers.filter((p) => p.id !== currentProvider && p.signedIn),
    ...providers.filter((p) => p.id !== currentProvider && !p.signedIn),
    ...providers.filter((p) => p.id === currentProvider),
  ]
  if (!ordered.length) {
    return <p className="px-2 py-2 text-[12px] text-muted-foreground">{t('No ready providers available')}</p>
  }
  return (
    <div className="flex flex-col gap-0.5">
      {ordered.map((p) => {
        const def = p.models.find((m) => m.isDefault) ?? p.models[0]
        const other = p.id !== currentProvider
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p.id, def?.id)}
            className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-(--hl)"
          >
            <Mark provider={p.id} size={15} />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{p.label}</span>
            {def && <span className="max-w-28 truncate text-[11px] text-muted-foreground">{def.label}</span>}
            {other && (
              <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                {t('2nd opinion')}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

/** Compact "Review with…" popover button placed in ChangesPanel, DiffPane, and Summary headers. */
export function ReviewWithButton({
  workspace,
  agent: explicitAgent,
  paths,
  compact = false,
  inSummary = false,
  onStarted,
}: {
  workspace: Workspace
  agent?: Agent
  paths?: string[]
  compact?: boolean
  inSummary?: boolean
  onStarted?: () => void
}) {
  useZh()
  const [open, setOpen] = useState(false)
  const [focus, setFocus] = useState('')
  const [notifyParent, setNotifyParent] = useState(false)
  const agent = useActiveAgentFor(workspace.id, explicitAgent)
  if (!agent) return null

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={t('Review changes with another model (read-only)')}
          aria-label={t('Review with…')}
          className={cn(
            'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground',
            open && 'bg-(--hl) text-foreground',
          )}
          data-testid="review-with-button"
        >
          <ScanEye className="size-3.5" />
          {!compact && <span>{t('Review with…')}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-[290px] p-2"
        data-summary-portal={inSummary ? 'true' : undefined}
      >
        <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground">
          <ShieldCheck className="size-3.5 text-primary" />
          <span>{t('Read-only review on current uncommitted changes')}</span>
        </div>
        <input
          value={focus}
          onChange={(e) => setFocus(e.target.value)}
          placeholder={t('Optional focus (e.g. edge cases, security)…')}
          className="mb-1.5 h-7 w-full rounded-md border bg-background px-2 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <div className="mb-2 flex items-center rounded-md border bg-muted/40 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setNotifyParent(false)}
            className={cn(
              'flex-1 rounded px-1.5 py-0.5 transition-colors',
              !notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
            )}
          >
            {t('Pause for my review')}
          </button>
          <button
            type="button"
            onClick={() => setNotifyParent(true)}
            className={cn(
              'flex-1 rounded px-1.5 py-0.5 transition-colors',
              notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
            )}
          >
            {t('Return result to main')}
          </button>
        </div>
        <ProviderChoiceList
          currentProvider={agent.provider}
          onPick={(provider, model) => {
            setOpen(false)
            onStarted?.()
            void spawnReviewWorker(agent, provider, model, focus, paths, notifyParent)
            setFocus('')
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

function ReviewPromptDialogBody({ state }: { state: ReviewDialogState }) {
  const [focus, setFocus] = useState(state.focus)
  const [notifyParent, setNotifyParent] = useState(false)
  return (
    <Dialog open onOpenChange={(open) => !open && closeReviewDialog()}>
      <DialogContent className="max-w-[400px] gap-3">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[15px]">
            <ScanEye className="size-4 text-primary" />
            {t('Review changes with…')}
          </DialogTitle>
          <DialogDescription>
            {t('Runs a read-only reviewer in this workspace so it sees your uncommitted changes.')}
          </DialogDescription>
        </DialogHeader>
        <input
          value={focus}
          onChange={(e) => setFocus(e.target.value)}
          placeholder={t('Optional focus (e.g. edge cases, security)…')}
          className="h-8 w-full rounded-md border bg-background px-2.5 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <div className="flex items-center rounded-lg border bg-muted/40 p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => setNotifyParent(false)}
            className={cn(
              'flex-1 rounded-md px-2 py-1 transition-colors',
              !notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
            )}
          >
            {t('Pause for my review')}
          </button>
          <button
            type="button"
            onClick={() => setNotifyParent(true)}
            className={cn(
              'flex-1 rounded-md px-2 py-1 transition-colors',
              notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
            )}
          >
            {t('Return result to main')}
          </button>
        </div>
        <ProviderChoiceList
          currentProvider={state.agent.provider}
          onPick={(provider, model) => {
            closeReviewDialog()
            void spawnReviewWorker(state.agent, provider, model, focus, undefined, notifyParent)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

/** Dialog triggered by `/review-with` slash command. */
export function ReviewPromptDialog() {
  useZh()
  const state = useOrchestration((s) => s.reviewDialog)
  if (!state) return null
  return <ReviewPromptDialogBody key={`${state.agent.id}:${state.focus}`} state={state} />
}

function SideChatDialogBody({ state }: { state: SideChatDialogState }) {
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  const [prompt, setPrompt] = useState(state.prompt)
  const [chosenProvider, setChosenProvider] = useState(state.agent.provider)

  const submit = () => {
    const q = prompt.trim()
    if (!q) return
    closeSideChatDialog()
    void spawnSideChat(state.agent, q, chosenProvider)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeSideChatDialog()}>
      <DialogContent className="max-w-[480px] gap-3">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[15px]">
            <MessageSquareDashed className="size-4 text-primary" />
            {t('Read-only side chat (/btw)')}
          </DialogTitle>
          <DialogDescription>
            {t('Ask a quick question in this workspace without modifying files or polluting the main thread.')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-1">
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setChosenProvider(p.id)}
              className={cn(
                'flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] transition-colors',
                chosenProvider === p.id
                  ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                  : 'border-border text-muted-foreground hover:bg-(--hl)',
              )}
            >
              <Mark provider={p.id} size={14} />
              <span>{p.label}</span>
            </button>
          ))}
        </div>
        <textarea
          autoFocus
          rows={3}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              submit()
            }
          }}
          placeholder={t('Ask anything about this codebase…')}
          className="w-full resize-none rounded-lg border bg-background px-3 py-2 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={closeSideChatDialog}>
            {t('Cancel')}
          </Button>
          <Button size="sm" disabled={!prompt.trim()} onClick={submit}>
            {tf('Ask {}', providers.find((p) => p.id === chosenProvider)?.label ?? chosenProvider)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Dialog triggered by `/btw` (when called without inline text) or TitleMenu "Side chat". */
export function SideChatDialog() {
  useZh()
  const state = useOrchestration((s) => s.sideChatDialog)
  if (!state) return null
  return <SideChatDialogBody key={`${state.agent.id}:${state.prompt}`} state={state} />
}
