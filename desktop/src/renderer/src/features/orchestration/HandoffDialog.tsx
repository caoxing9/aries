import { ArrowRight, Bot, ChevronDown, FileText, GitFork, Loader2, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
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
import { type Provider, providerAvailable, providerDefaultModel } from '@aries/core/model'
import { emptySession, type Session } from '@aries/core/session'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { thinkingOptions } from '../composer/controls'
import { Mark } from '../composer/marks'
import { remoteProvidersOf, useBorrow, useLenders, useRemoteHostState } from '../hosts/borrow'
import { computerKey, useOthers } from '../hosts/others'
import { followComputers } from '../hosts/store'
import {
  closeHandoffDialog,
  defaultHandoffMode,
  type HandoffDraft,
  modeRank,
  patchHandoff,
  submitHandoff,
  useOrchestration,
} from './store'

const EMPTY = emptySession()
const nothing = { getState: () => EMPTY, getInitialState: () => EMPTY, subscribe: () => () => {} }

function LenderHostPill({
  id,
  name,
  selected,
  onSelect,
}: {
  id: string
  name: string
  selected: boolean
  onSelect: () => void
}) {
  const session = useOthers((s) => s.sessions[computerKey(id)])
  const conn = useStore((session?.store ?? nothing) as Session['store'], (s) => s.conn.status)
  const online = conn === 'open'
  return (
    <button
      type="button"
      data-testid={`handoff-host-${id}`}
      onClick={onSelect}
      className={cn(
        'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
        selected
          ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
          : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
      )}
    >
      <span className={cn('size-1.5 shrink-0 rounded-full', online ? 'bg-(--dot-ok)' : 'bg-muted-foreground/40')} />
      <span className="truncate">{name}</span>
      {!online && <span className="text-xs text-muted-foreground">{t('Offline')}</span>}
    </button>
  )
}

function HandoffDialogBody({ handoff }: { handoff: HandoffDraft }) {
  const allProviders = useApp((s) => s.providers)
  const localProviders = useMemo(() => allProviders.filter(providerAvailable), [allProviders])
  const lenders = useLenders()
  const isGuest = useBorrow((s) => !!s.on[handoff.agent.id])
  const canPickHost = !isGuest && (lenders.length > 0 || !!handoff.agent.agentHostId)
  const remote = useRemoteHostState(handoff.agentHost)
  const selectedHost = handoff.agentHost ? (lenders.find((h) => h.id === handoff.agentHost) ?? null) : null

  useEffect(() => {
    if (canPickHost) followComputers()
  }, [canPickHost])

  const providers = handoff.agentHost ? remote.providers : localProviders
  const allKnownProviders = useMemo(
    () => (remote.providers.length ? [...allProviders, ...remote.providers] : allProviders),
    [allProviders, remote.providers],
  )
  const maxRank = handoff.agentHost && !remote.trusted ? 3 : 4
  const [showBrief, setShowBrief] = useState(!!handoff.hasPrefill)

  const targetProvider = providers.find((p) => p.id === handoff.provider) ?? providers[0]
  const models = targetProvider?.models ?? []
  const thinkingOpts = thinkingOptions(targetProvider, handoff.model)
  const modes = useMemo(() => {
    const allModes = targetProvider?.modes ?? []
    if (!targetProvider || maxRank >= 4) return allModes
    const fam = targetProvider.family ?? targetProvider.id
    return allModes.filter((m) => modeRank(fam, m.id, targetProvider) <= maxRank)
  }, [targetProvider, maxRank])

  useEffect(() => {
    if (!handoff.agentHost || !remote.connected || !remote.providers.length) return
    const match = remote.providers.find((p) => p.id === handoff.provider)
    const active = match ?? remote.providers[0]
    if (!active) return
    const hasModel = !!handoff.model && active.models.some((m) => m.id === handoff.model)
    const def = providerDefaultModel(active)
    const nextModel = hasModel ? handoff.model : def?.id
    const nextThinking = hasModel
      ? handoff.thinkingId
      : active.defaultThinking && nextModel === active.defaultModel
        ? active.defaultThinking
        : def?.defaultThinking
    const fam = active.family ?? active.id
    const modeOk =
      !!handoff.modeId &&
      active.modes.some((m) => m.id === handoff.modeId) &&
      modeRank(fam, handoff.modeId, active) <= maxRank
    const nextModeId = modeOk
      ? handoff.modeId
      : defaultHandoffMode(handoff.agent, active, handoff.mode, allKnownProviders, maxRank)
    if (
      active.id !== handoff.provider ||
      nextModel !== handoff.model ||
      nextThinking !== handoff.thinkingId ||
      nextModeId !== handoff.modeId
    ) {
      patchHandoff({
        provider: active.id,
        model: nextModel,
        thinkingId: nextThinking,
        modeId: nextModeId,
      })
    }
  }, [
    handoff.agent,
    handoff.agentHost,
    handoff.mode,
    handoff.modeId,
    handoff.model,
    handoff.provider,
    handoff.thinkingId,
    remote.connected,
    remote.providers,
    maxRank,
    allKnownProviders,
  ])

  const baseFromLabel = allProviders.find((p) => p.id === handoff.agent.provider)?.label ?? handoff.agent.provider
  const fromLabel = handoff.agent.agentOf ? `${baseFromLabel} · ${handoff.agent.agentOf}` : baseFromLabel
  const baseToLabel = targetProvider?.label ?? handoff.provider
  const toLabel = selectedHost ? `${baseToLabel} · ${selectedHost.name}` : baseToLabel

  const pickProvider = (p: Provider | undefined, hostId: string | null, nextMode = handoff.mode) => {
    const trusted = !hostId || lenders.find((h) => h.id === hostId)?.trusted === true
    const def = providerDefaultModel(p)
    const known = p ? [...allProviders, p] : allProviders
    patchHandoff({
      agentHost: hostId,
      provider: p?.id ?? (hostId ? 'claude' : handoff.provider),
      model: def?.id,
      thinkingId: p?.defaultThinking && def?.id === p.defaultModel ? p.defaultThinking : def?.defaultThinking,
      modeId: defaultHandoffMode(handoff.agent, p, nextMode, known, trusted ? 4 : 3),
      error: undefined,
    })
  }

  const selectHost = (hostId: string | null) => {
    if (hostId === handoff.agentHost) return
    const nextList = hostId ? remoteProvidersOf(hostId) : localProviders
    const nextProvider =
      (hostId
        ? nextList[0]
        : (nextList.find((p) => p.id === handoff.agent.provider && !!handoff.agent.agentHostId) ??
          nextList.find((p) => p.id !== handoff.agent.provider) ??
          nextList[0])) ?? undefined
    pickProvider(nextProvider, hostId)
  }

  const selectProvider = (providerId: string) => {
    pickProvider(
      providers.find((x) => x.id === providerId),
      handoff.agentHost,
    )
  }

  const selectHandoffMode = (mode: 'in_place' | 'new_conversation') => {
    patchHandoff({
      mode,
      modeId: defaultHandoffMode(handoff.agent, targetProvider, mode, allKnownProviders, maxRank),
    })
  }

  const remoteUnavailable = !!handoff.agentHost && (!selectedHost || !remote.connected || remote.providers.length === 0)
  const canSubmit = !handoff.submitting && !handoff.loading && !remoteUnavailable && !!targetProvider

  return (
    <Dialog open onOpenChange={(open) => !open && closeHandoffDialog()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[88vh] w-[min(92vw,680px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        data-testid="handoff-dialog"
      >
        <DialogHeader className="shrink-0 gap-1.5 px-6 pt-5 pb-3">
          <div className="flex items-center justify-between gap-3">
            <DialogTitle className="flex min-w-0 items-center gap-2">
              <Mark provider={handoff.agent.provider} size={18} />
              <span className="truncate">{fromLabel}</span>
              <ArrowRight className="size-(--icon-md) shrink-0 text-muted-foreground" />
              <Mark provider={targetProvider?.id ?? handoff.provider} size={18} />
              <span className="truncate">{toLabel}</span>
            </DialogTitle>
            <DialogCloseButton className="-mr-1.5" />
          </div>
          <DialogDescription>
            {t('Hand off context automatically, or expand the summary to trim off-track history.')}
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-1">
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => selectHandoffMode('in_place')}
              className={cn(
                'flex flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                handoff.mode === 'in_place' ? 'border-primary/60 bg-primary/8' : 'border-border hover:bg-(--hl)',
              )}
            >
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <RefreshCw className="size-(--icon-md) text-primary" />
                {t('Continue here')}
              </span>
              <span className="text-xs text-muted-foreground">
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
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <GitFork className="size-(--icon-md) text-primary" />
                {t('Clean conversation')}
              </span>
              <span className="text-xs text-muted-foreground">
                {t('Start fresh with only this brief (best for Plan → Implement)')}
              </span>
            </button>
          </div>

          {canPickHost && (
            <div className="flex flex-col gap-1.5" data-testid="handoff-host-picker">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Bot className="size-(--icon-sm)" />
                <span>{t('Whose agent')}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="handoff-host-local"
                  onClick={() => selectHost(null)}
                  className={cn(
                    'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                    handoff.agentHost === null
                      ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                      : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                  )}
                >
                  <span>{t('This computer')}</span>
                </button>
                {lenders.map((h) =>
                  h.id ? (
                    <LenderHostPill
                      key={h.id}
                      id={h.id}
                      name={h.name}
                      selected={handoff.agentHost === h.id}
                      onSelect={() => selectHost(h.id)}
                    />
                  ) : null,
                )}
              </div>
            </div>
          )}

          {handoff.agentHost && remoteUnavailable ? (
            <div
              className="flex items-center gap-2 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5 text-sm text-muted-foreground"
              data-testid="handoff-host-status"
            >
              {remote.connecting && selectedHost ? (
                <>
                  <Loader2 className="size-(--icon-sm) shrink-0 animate-spin text-primary" />
                  <span>{tf('Connecting to “{}”…', selectedHost.name)}</span>
                </>
              ) : !selectedHost || !remote.connected ? (
                <span className="text-(--danger)">
                  {tf('“{}” is not connected', selectedHost?.name ?? handoff.agentHost)}
                </span>
              ) : (
                <span className="text-(--danger)">
                  {tf('“{}” has no Claude Code available to use', selectedHost.name)}
                </span>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {providers.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => selectProvider(p.id)}
                      className={cn(
                        'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                        (targetProvider?.id ?? handoff.provider) === p.id
                          ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                          : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                      )}
                    >
                      <Mark provider={p.id} size={14} />
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  {models.length > 0 && (
                    <select
                      aria-label={t('Model')}
                      value={handoff.model ?? ''}
                      onChange={(e) => {
                        const m = models.find((x) => x.id === e.target.value)
                        patchHandoff({ model: e.target.value, thinkingId: m?.defaultThinking })
                      }}
                      className="h-8 max-w-[230px] rounded-lg border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary/60"
                    >
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {thinkingOpts.length > 0 && (
                    <select
                      aria-label={t('Thinking level')}
                      value={handoff.thinkingId ?? ''}
                      onChange={(e) => patchHandoff({ thinkingId: e.target.value || undefined })}
                      className="h-8 max-w-[140px] rounded-lg border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary/60"
                    >
                      {thinkingOpts.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {t(opt.label)}
                        </option>
                      ))}
                    </select>
                  )}
                  {modes.length > 0 && (
                    <select
                      aria-label={t('Permissions')}
                      value={handoff.modeId ?? ''}
                      onChange={(e) => patchHandoff({ modeId: e.target.value || undefined })}
                      className="h-8 max-w-[180px] rounded-lg border bg-background px-2.5 text-sm text-foreground outline-none focus:border-primary/60"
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
              {handoff.agentHost && !remote.trusted && (
                <p className="text-xs text-muted-foreground">
                  {t(
                    'This computer is not fully trusted: Bypass is disabled and commands ask before leaving this folder.',
                  )}
                </p>
              )}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="handoff-prompt" className="text-sm font-medium text-muted-foreground">
              {t('Next instruction (optional)')}
            </label>
            <input
              id="handoff-prompt"
              autoFocus={!handoff.hasPrefill}
              value={handoff.initialPrompt}
              onChange={(e) => patchHandoff({ initialPrompt: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
                  e.preventDefault()
                  void submitHandoff()
                }
              }}
              placeholder={
                handoff.mode === 'in_place'
                  ? t('Leave empty to switch now and type your next message later')
                  : t('What should the new agent do first?')
              }
              className="h-10 rounded-xl border bg-background px-3.5 text-base text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
            />
          </div>

          <div className="flex flex-col overflow-hidden rounded-xl border bg-muted/20">
            <button
              type="button"
              onClick={() => setShowBrief((v) => !v)}
              data-testid="handoff-brief-toggle"
              className="flex items-center gap-2 px-3.5 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
            >
              {handoff.loading ? (
                <Loader2 className="size-(--icon-sm) shrink-0 animate-spin text-primary" />
              ) : (
                <FileText className="size-(--icon-sm) shrink-0 text-primary/80" />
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
                <ChevronDown className={cn('size-(--icon-sm) transition-transform', showBrief && 'rotate-180')} />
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
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
                      e.preventDefault()
                      void submitHandoff()
                    }
                  }}
                  placeholder={t('Goal, key decisions, constraints, and next steps…')}
                  className="scroll-thin min-h-[190px] w-full resize-y rounded-lg border bg-background px-3 py-2 font-mono text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
                />
              </div>
            )}
          </div>

          {handoff.error && <p className="text-sm text-(--danger)">{handoff.error}</p>}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2.5 px-6 pt-3 pb-5">
          <Button variant="secondary" size="sm" className="h-8 px-3.5 text-sm" onClick={closeHandoffDialog}>
            {t('Cancel')}
          </Button>
          <Button size="sm" className="h-8 px-4 text-sm" disabled={!canSubmit} onClick={() => void submitHandoff()}>
            {handoff.submitting && <Loader2 className="size-(--icon-sm) animate-spin" />}
            {handoff.mode === 'in_place' ? tf('Switch to {}', toLabel) : tf('Start in {}', toLabel)}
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
