import { ChevronDown, MessageSquareDashed, ScanEye, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { modelShortLabel } from '@aries/core/mentions'
import { providerAvailable, providerDefaultModel, type Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { notify, useApp } from '@/store/app'
import { usePages } from '../pages/store'
import { Mark } from '../composer/marks'
import {
  closeReviewDialog,
  closeSideChatDialog,
  configuredOrchestrationTarget,
  currentReviewAgent,
  currentReviewProvider,
  type ReviewDialogState,
  type SideChatDialogState,
  spawnReviewWorker,
  spawnSideChat,
  useOrchestration,
} from './store'

function ProviderChoiceList({
  currentProvider,
  onPick,
}: {
  currentProvider: string
  onPick: (provider: string, model?: string) => void
}) {
  const allProviders = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const providers = allProviders.filter(providerAvailable)
  const configured = configuredOrchestrationTarget('reviewDefault', config, allProviders)
  // Put configured default reviewer first, then signed-in other providers for independent second opinions.
  const ordered = [
    ...providers.filter((p) => p.id === configured?.provider),
    ...providers.filter((p) => p.id !== configured?.provider && p.id !== currentProvider && p.signedIn),
    ...providers.filter((p) => p.id !== configured?.provider && p.id !== currentProvider && !p.signedIn),
    ...providers.filter((p) => p.id !== configured?.provider && p.id === currentProvider),
  ]
  if (!ordered.length) {
    return <p className="px-2 py-2 text-[12px] text-muted-foreground">{t('No ready providers available')}</p>
  }
  return (
    <div className="flex flex-col gap-1">
      {ordered.map((p) => {
        const isConfigured = configured?.provider === p.id
        const def =
          (isConfigured && configured?.model ? p.models.find((m) => m.id === configured.model) : undefined) ??
          providerDefaultModel(p)
        const modelId = isConfigured && configured?.model ? configured.model : def?.id
        const modelText = def ? modelShortLabel(p, def) : modelId
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p.id, modelId)}
            className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-(--hl)"
          >
            <Mark provider={p.id} size={18} />
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{p.label}</span>
              {isConfigured && (
                <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t('Default')}
                </span>
              )}
            </span>
            {modelText && <span className="max-w-44 truncate text-[12px] text-muted-foreground">{modelText}</span>}
          </button>
        )
      })}
    </div>
  )
}

export function ReviewChangesButton({
  workspace,
  paths,
  compact = false,
  onStarted,
}: {
  workspace: Workspace
  paths?: string[]
  compact?: boolean
  onStarted?: () => void
}) {
  useZh()
  const [starting, setStarting] = useState(false)
  const agent = useApp((state) => currentReviewAgent(workspace.id, state))
  const providers = useApp((state) => state.providers)
  const diagnostics = usePages((state) => state.diagnostics)
  if (!agent) return null

  const provider = currentReviewProvider(agent, providers, diagnostics)
  const title = provider
    ? tf('Read-only review · {}', provider.label)
    : t('Read-only review is unavailable for this conversation.')
  return (
    <button
      type="button"
      title={title}
      aria-label={t('Review changes')}
      disabled={starting}
      onClick={async () => {
        if (!provider) return notify(title, 'error')
        setStarting(true)
        try {
          if (await spawnReviewWorker(agent, agent.provider, agent.model, undefined, paths)) onStarted?.()
        } finally {
          setStarting(false)
        }
      }}
      className="flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground disabled:opacity-50"
    >
      <ScanEye className="size-3.5" />
      {!compact && <span>{t('Review changes')}</span>}
    </button>
  )
}

function ReviewPromptDialogBody({ state }: { state: ReviewDialogState }) {
  const [focus, setFocus] = useState(state.focus)
  const [notifyParent, setNotifyParent] = useState(false)
  const [showOptions, setShowOptions] = useState(!!state.focus.trim())
  return (
    <Dialog open onOpenChange={(open) => !open && closeReviewDialog()}>
      <DialogContent className="w-[min(92vw,460px)] gap-3 sm:max-w-none">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[16px] leading-[18px]">
            <ScanEye className="size-4 text-primary" />
            {t('Review changes with…')}
          </DialogTitle>
          <DialogDescription>
            {t('Runs a read-only reviewer in this workspace so it sees your uncommitted changes.')}
          </DialogDescription>
        </DialogHeader>
        <ProviderChoiceList
          currentProvider={state.agent.provider}
          onPick={(provider, model) => {
            closeReviewDialog()
            void spawnReviewWorker(state.agent, provider, model, focus, undefined, notifyParent)
          }}
        />
        <div className="border-t border-border/60 pt-2">
          <button
            type="button"
            onClick={() => setShowOptions((v) => !v)}
            className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[12px] text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground"
          >
            <ShieldCheck className="size-3.5 shrink-0 text-primary/80" />
            <span className="min-w-0 flex-1 truncate">
              {t('Read-only')} · {notifyParent ? t('Return result to main') : t('Pause for my review')}
            </span>
            <span className="shrink-0 text-[11.5px]">{t('Adjust')}</span>
            <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', showOptions && 'rotate-180')} />
          </button>
          {showOptions && (
            <div className="mt-2 flex flex-col gap-2">
              <input
                value={focus}
                onChange={(e) => setFocus(e.target.value)}
                placeholder={t('Optional focus (e.g. edge cases, security)…')}
                className="h-9 w-full rounded-lg border bg-background px-3 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
              />
              <div className="flex items-center rounded-lg border bg-muted/40 p-0.5 text-[12px]">
                <button
                  type="button"
                  onClick={() => setNotifyParent(false)}
                  className={cn(
                    'flex-1 rounded-md px-2.5 py-1.5 transition-colors',
                    !notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
                  )}
                >
                  {t('Pause for my review')}
                </button>
                <button
                  type="button"
                  onClick={() => setNotifyParent(true)}
                  className={cn(
                    'flex-1 rounded-md px-2.5 py-1.5 transition-colors',
                    notifyParent ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground',
                  )}
                >
                  {t('Return result to main')}
                </button>
              </div>
            </div>
          )}
        </div>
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
  const allProviders = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const providers = allProviders.filter(providerAvailable)
  const configured = configuredOrchestrationTarget('sideChatDefault', config, allProviders)
  const [prompt, setPrompt] = useState(state.prompt)
  const [chosenProvider, setChosenProvider] = useState(configured?.provider ?? state.agent.provider)

  const submit = () => {
    const q = prompt.trim()
    if (!q) return
    closeSideChatDialog()
    const chosenModel =
      configured && chosenProvider === configured.provider
        ? configured.model
        : chosenProvider !== state.agent.provider
          ? providerDefaultModel(providers.find((p) => p.id === chosenProvider))?.id
          : undefined
    void spawnSideChat(state.agent, q, chosenProvider, chosenModel)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeSideChatDialog()}>
      <DialogContent className="w-[min(92vw,600px)] gap-4 sm:max-w-none">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[16px] leading-[18px]">
            <MessageSquareDashed className="size-4 text-primary" />
            {t('Read-only side chat (/btw)')}
          </DialogTitle>
          <DialogDescription>
            {t('Ask a quick question in this workspace without modifying files or polluting the main thread.')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-1.5">
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setChosenProvider(p.id)}
              className={cn(
                'flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12.5px] transition-colors',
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
          rows={4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              submit()
            }
          }}
          placeholder={t('Ask anything about this workspace…')}
          className="scroll-thin min-h-[108px] w-full resize-y rounded-xl border bg-background px-3.5 py-2.5 text-[13.5px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <div className="flex justify-end gap-2.5">
          <Button variant="secondary" size="sm" className="h-8 px-3.5 text-[12.5px]" onClick={closeSideChatDialog}>
            {t('Cancel')}
          </Button>
          <Button size="sm" className="h-8 px-4 text-[12.5px]" disabled={!prompt.trim()} onClick={submit}>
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
