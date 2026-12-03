// One-click cross-model diff review popover ("Review with…") and `/btw` quick prompt dialog.

import { MessageSquareDashed, ScanEye, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { t, tf, useZh } from '@/i18n'
import { type Agent, providerAvailable, type Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { openAgentId, useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import { closeReviewDialog, closeSideChatDialog, spawnReviewWorker, spawnSideChat, useOrchestration } from './store'

/** Resolves the active conversation for `workspace` (falling back to its newest conversation). */
function activeAgentFor(workspace: Workspace): Agent | undefined {
  const { agents } = useApp.getState()
  const open = openAgentId()
  if (open && agents[open]?.workspaceId === workspace.id) return agents[open]
  return Object.values(agents)
    .filter((a) => !a.archived && !a.parentId && a.workspaceId === workspace.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

function ProviderChoiceList({
  currentProvider,
  onPick,
}: {
  currentProvider: string
  onPick: (provider: string, model?: string) => void
}) {
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  // Put different providers first for independent second-opinion reviews.
  const ordered = [
    ...providers.filter((p) => p.id !== currentProvider),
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

/** Compact "Review with…" popover button placed in ChangesPanel and DiffPane headers. */
export function ReviewWithButton({
  workspace,
  paths,
  compact = false,
}: {
  workspace: Workspace
  paths?: string[]
  compact?: boolean
}) {
  useZh()
  const [open, setOpen] = useState(false)
  const [focus, setFocus] = useState('')
  const agent = activeAgentFor(workspace)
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
      <PopoverContent align="end" sideOffset={6} className="w-[290px] p-2">
        <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[11.5px] text-muted-foreground">
          <ShieldCheck className="size-3.5 text-primary" />
          <span>{t('Read-only review on current uncommitted changes')}</span>
        </div>
        <input
          value={focus}
          onChange={(e) => setFocus(e.target.value)}
          placeholder={t('Optional focus (e.g. edge cases, security)…')}
          className="mb-2 h-7 w-full rounded-md border bg-background px-2 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <ProviderChoiceList
          currentProvider={agent.provider}
          onPick={(provider, model) => {
            setOpen(false)
            void spawnReviewWorker(agent, provider, model, focus, paths)
            setFocus('')
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

/** Dialog triggered by `/review-with` slash command. */
export function ReviewPromptDialog() {
  useZh()
  const state = useOrchestration((s) => s.reviewDialog)
  const [focus, setFocus] = useState('')
  if (!state) return null
  const currentFocus = focus || state.focus
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          setFocus('')
          closeReviewDialog()
        }
      }}
    >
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
          value={currentFocus}
          onChange={(e) => setFocus(e.target.value)}
          placeholder={t('Optional focus (e.g. edge cases, security)…')}
          className="h-8 w-full rounded-md border bg-background px-2.5 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <ProviderChoiceList
          currentProvider={state.agent.provider}
          onPick={(provider, model) => {
            const note = currentFocus
            setFocus('')
            closeReviewDialog()
            void spawnReviewWorker(state.agent, provider, model, note)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

/** Dialog triggered by `/btw` (when called without inline text) or TitleMenu "Side chat". */
export function SideChatDialog() {
  useZh()
  const state = useOrchestration((s) => s.sideChatDialog)
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  const [prompt, setPrompt] = useState('')
  const [provider, setProvider] = useState<string | null>(null)
  if (!state) return null
  const chosenProvider = provider ?? state.agent.provider
  const text = prompt || state.prompt

  const submit = () => {
    if (!text.trim()) return
    const q = text.trim()
    const p = chosenProvider
    setPrompt('')
    setProvider(null)
    closeSideChatDialog()
    void spawnSideChat(state.agent, q, p)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          setPrompt('')
          setProvider(null)
          closeSideChatDialog()
        }
      }}
    >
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
              onClick={() => setProvider(p.id)}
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
          value={text}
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
          <Button size="sm" disabled={!text.trim()} onClick={submit}>
            {tf('Ask {}', providers.find((p) => p.id === chosenProvider)?.label ?? chosenProvider)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
