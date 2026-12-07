// Structured cross-provider handoff dialog with progressive disclosure:
// Switch providers in place or start a clean conversation in 1 click; the
// AI-prepared handoff brief stays neatly tucked behind a toggle unless the
// user wants to inspect or edit it (or pre-filled a plan from a reply).

import { ArrowRight, ChevronDown, FileText, GitFork, Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { providerAvailable, providerDefaultModel } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import {
  closeHandoffDialog,
  defaultHandoffMode,
  type HandoffDraft,
  patchHandoff,
  submitHandoff,
  useOrchestration,
} from './store'

function HandoffDialogBody({ handoff }: { handoff: HandoffDraft }) {
  const allProviders = useApp((s) => s.providers)
  const providers = allProviders.filter(providerAvailable)
  const [showBrief, setShowBrief] = useState(!!handoff.hasPrefill)

  const targetProvider = providers.find((p) => p.id === handoff.provider)
  const models = targetProvider?.models ?? []
  const modes = targetProvider?.modes ?? []
  const fromLabel = allProviders.find((p) => p.id === handoff.agent.provider)?.label ?? handoff.agent.provider

  const selectProvider = (providerId: string) => {
    const p = providers.find((x) => x.id === providerId)
    const def = providerDefaultModel(p)
    patchHandoff({
      provider: providerId,
      model: def?.id,
      thinkingId: p?.defaultThinking && def?.id === p.defaultModel ? p.defaultThinking : def?.defaultThinking,
      modeId: defaultHandoffMode(handoff.agent, p, handoff.mode, allProviders),
    })
  }

  const selectHandoffMode = (mode: 'in_place' | 'new_conversation') => {
    patchHandoff({
      mode,
      modeId: defaultHandoffMode(handoff.agent, targetProvider, mode, allProviders),
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeHandoffDialog()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[88vh] w-[min(92vw,680px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        data-testid="handoff-dialog"
      >
        <DialogHeader className="shrink-0 gap-1.5 px-6 pt-5 pb-3">
          <div className="flex items-center justify-between gap-3">
            <DialogTitle className="flex min-w-0 items-center gap-2 text-[16px] leading-snug">
              <Mark provider={handoff.agent.provider} size={18} />
              <span className="truncate">{fromLabel}</span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              <Mark provider={handoff.provider} size={18} />
              <span className="truncate">{targetProvider?.label ?? handoff.provider}</span>
            </DialogTitle>
            <DialogCloseButton className="-mr-1.5" />
          </div>
          <DialogDescription>
            {t('Hand off context automatically, or expand the summary to trim off-track history.')}
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-1">
          {/* Mode toggle: seamless in-place segment vs clean new conversation */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => selectHandoffMode('in_place')}
              className={cn(
                'flex flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                handoff.mode === 'in_place' ? 'border-primary/60 bg-primary/8' : 'border-border hover:bg-(--hl)',
              )}
            >
              <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                <RefreshCw className="size-4 text-primary" />
                {t('Continue here')}
              </span>
              <span className="text-[11.5px] leading-snug text-muted-foreground">
                {t('Keep this timeline and switch provider in place')}
              </span>
            </button>
            <button
              type="button"
              onClick={() => selectHandoffMode('new_conversation')}
              className={cn(
                'flex flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                handoff.mode === 'new_conversation'
                  ? 'border-primary/60 bg-primary/8'
                  : 'border-border hover:bg-(--hl)',
              )}
            >
              <span className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
                <GitFork className="size-4 text-primary" />
                {t('Clean conversation')}
              </span>
              <span className="text-[11.5px] leading-snug text-muted-foreground">
                {t('Start fresh with only this brief (best for Plan → Implement)')}
              </span>
            </button>
          </div>

          {/* Target provider, model & permission pickers */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {providers.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => selectProvider(p.id)}
                  className={cn(
                    'flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12.5px] transition-colors',
                    handoff.provider === p.id
                      ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                      : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                  )}
                >
                  <Mark provider={p.id} size={14} />
                  <span>{p.label}</span>
                </button>
              ))}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {models.length > 0 && (
                <select
                  aria-label={t('Model')}
                  value={handoff.model ?? ''}
                  onChange={(e) => {
                    const m = models.find((x) => x.id === e.target.value)
                    patchHandoff({ model: e.target.value, thinkingId: m?.defaultThinking })
                  }}
                  className="h-8 max-w-[230px] rounded-lg border bg-background px-2.5 text-[12.5px] text-foreground outline-none focus:border-primary/60"
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              )}
              {modes.length > 0 && (
                <select
                  aria-label={t('Permissions')}
                  value={handoff.modeId ?? ''}
                  onChange={(e) => patchHandoff({ modeId: e.target.value || undefined })}
                  className="h-8 max-w-[180px] rounded-lg border bg-background px-2.5 text-[12.5px] text-foreground outline-none focus:border-primary/60"
                >
                  {modes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {t(m.label)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {/* Optional immediate first message */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="handoff-prompt" className="text-[12.5px] font-medium text-muted-foreground">
              {t('Next instruction (optional)')}
            </label>
            <input
              id="handoff-prompt"
              autoFocus={!handoff.hasPrefill}
              value={handoff.initialPrompt}
              onChange={(e) => patchHandoff({ initialPrompt: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void submitHandoff()
                }
              }}
              placeholder={
                handoff.mode === 'in_place'
                  ? t('Leave empty to switch now and type your next message later')
                  : t('What should the new agent do first?')
              }
              className="h-10 rounded-xl border bg-background px-3.5 text-[13.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
            />
          </div>

          {/* Collapsible AI-prepared handoff brief (expanded only if pre-filled or clicked) */}
          <div className="flex flex-col overflow-hidden rounded-xl border bg-muted/20">
            <button
              type="button"
              onClick={() => setShowBrief((v) => !v)}
              data-testid="handoff-brief-toggle"
              className="flex items-center gap-2 px-3.5 py-2.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
            >
              {handoff.loading ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
              ) : (
                <FileText className="size-3.5 shrink-0 text-primary/80" />
              )}
              <span className="min-w-0 flex-1 truncate">
                {handoff.loading
                  ? t('Preparing summary…')
                  : handoff.brief.trim()
                    ? `${t('Handoff summary ready')} (${handoff.brief.trim().length})`
                    : t('Handoff brief')}
              </span>
              <span className="flex shrink-0 items-center gap-1 font-medium text-foreground">
                {t('View / edit')}
                <ChevronDown className={cn('size-3.5 transition-transform', showBrief && 'rotate-180')} />
              </span>
            </button>

            {showBrief && (
              <div className="border-t bg-background/60 p-3">
                <textarea
                  id="handoff-brief"
                  rows={9}
                  value={handoff.brief}
                  onChange={(e) => patchHandoff({ brief: e.target.value })}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void submitHandoff()
                    }
                  }}
                  placeholder={t('Goal, key decisions, constraints, and next steps…')}
                  className="scroll-thin min-h-[190px] w-full resize-y rounded-lg border bg-background px-3 py-2 font-mono text-[12.5px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
                />
              </div>
            )}
          </div>

          {handoff.error && <p className="text-[12.5px] text-(--danger)">{handoff.error}</p>}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2.5 px-6 pt-3 pb-5">
          <Button variant="secondary" size="sm" className="h-8 px-3.5 text-[12.5px]" onClick={closeHandoffDialog}>
            {t('Cancel')}
          </Button>
          <Button
            size="sm"
            className="h-8 px-4 text-[12.5px]"
            disabled={handoff.submitting || handoff.loading}
            onClick={() => void submitHandoff()}
          >
            {handoff.submitting && <Loader2 className="size-3.5 animate-spin" />}
            {handoff.mode === 'in_place'
              ? tf('Switch to {}', targetProvider?.label ?? handoff.provider)
              : tf('Start in {}', targetProvider?.label ?? handoff.provider)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function HandoffDialog() {
  useZh()
  const handoff = useOrchestration((s) => s.handoff)
  if (!handoff) return null
  return <HandoffDialogBody key={`${handoff.agent.id}:${handoff.hasPrefill ? 'pre' : 'auto'}`} handoff={handoff} />
}
