// Lightweight "/delegate" modal: spawns a supervised child worker on any
// available provider (defaulting to an isolated git worktree for safe edits,
// or shared read-only inspection) and docks it beside the main conversation.

import { GitBranch, GitFork, Loader2, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { providerAvailable } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Mark } from '../composer/marks'
import {
  closeDelegateDialog,
  type DelegateDialogState,
  defaultOtherProvider,
  defaultWorktreeMode,
  modeRank,
  spawnDelegatedWorker,
  useOrchestration,
} from './store'
import { providerFamily } from '@aries/core/model'

function DelegateDialogBody({ state }: { state: DelegateDialogState }) {
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  // Order signed-in other providers first so cross-model delegation is one click away.
  const ordered = [
    ...providers.filter((p) => p.id !== state.agent.provider && p.signedIn),
    ...providers.filter((p) => p.id !== state.agent.provider && !p.signedIn),
    ...providers.filter((p) => p.id === state.agent.provider),
  ]
  const initial = defaultOtherProvider(state.agent.provider)
  const initialProvider = ordered.find((p) => p.id === (initial?.provider ?? state.agent.provider)) ?? ordered[0]
  const [provider, setProvider] = useState(initialProvider?.id ?? state.agent.provider)
  const [model, setModel] = useState<string | undefined>(initial?.model)
  const [modeId, setModeId] = useState<string | undefined>(() =>
    defaultWorktreeMode(state.agent, initialProvider, providers),
  )
  const [isolation, setIsolation] = useState<'worktree' | 'readonly'>('worktree')
  const [label, setLabel] = useState('')
  const [prompt, setPrompt] = useState(state.prompt)
  const [submitting, setSubmitting] = useState(false)

  const targetProvider = ordered.find((p) => p.id === provider) ?? ordered[0]
  const models = targetProvider?.models ?? []
  const targetFam = targetProvider ? providerFamily(targetProvider.id, providers) : 'claude'
  const worktreeModes = (targetProvider?.modes ?? []).filter((m) => modeRank(targetFam, m.id) >= 1)

  const selectProvider = (id: string) => {
    const p = ordered.find((x) => x.id === id)
    const def = p?.models.find((m) => m.isDefault) ?? p?.models[0]
    setProvider(id)
    setModel(def?.id)
    setModeId(defaultWorktreeMode(state.agent, p, providers))
  }

  const submit = async () => {
    const q = prompt.trim()
    if (!q || submitting || !targetProvider) return
    setSubmitting(true)
    const created = await spawnDelegatedWorker(state.agent, {
      provider: targetProvider.id,
      model,
      modeId: isolation === 'worktree' ? modeId : undefined,
      prompt: q,
      label: label.trim() || undefined,
      isolation,
    })
    setSubmitting(false)
    if (created) closeDelegateDialog()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeDelegateDialog()}>
      <DialogContent className="max-w-[540px] gap-4" data-testid="delegate-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[15px]">
            <GitFork className="size-4 text-primary" />
            {t('Delegate a parallel subtask')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'Runs a supervised child agent beside this conversation. Results summarize back automatically, and worktree edits can be applied with one click.',
            )}
          </DialogDescription>
        </DialogHeader>

        {/* Provider pills + model selector */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {ordered.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => selectProvider(p.id)}
                className={cn(
                  'flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] transition-colors',
                  targetProvider?.id === p.id
                    ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                )}
              >
                <Mark provider={p.id} size={14} />
                <span>{p.label}</span>
              </button>
            ))}
          </div>
          {models.length > 0 && (
            <select
              aria-label={t('Model')}
              value={model ?? ''}
              onChange={(e) => setModel(e.target.value || undefined)}
              className="ml-auto h-7 max-w-[210px] rounded-md border bg-background px-2 text-[12px] text-foreground outline-none focus:border-primary/60"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Isolation mode toggle */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setIsolation('worktree')}
            className={cn(
              'flex flex-col gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors',
              isolation === 'worktree' ? 'border-primary/60 bg-primary/8' : 'border-border hover:bg-(--hl)',
            )}
          >
            <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-foreground">
              <GitBranch className="size-3.5 text-primary" />
              {t('Isolated workspace')}
            </span>
            <span className="text-[11px] text-muted-foreground">
              {t('Isolated worktree (git) or output folder; apply back when ready')}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setIsolation('readonly')}
            className={cn(
              'flex flex-col gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors',
              isolation === 'readonly' ? 'border-primary/60 bg-primary/8' : 'border-border hover:bg-(--hl)',
            )}
          >
            <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-foreground">
              <ShieldCheck className="size-3.5 text-primary" />
              {t('Read-only workspace')}
            </span>
            <span className="text-[11px] text-muted-foreground">
              {t('Inspects current files & diffs without writing')}
            </span>
          </button>
        </div>

        {/* Optional short worker label + worktree permission mode */}
        <div className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor="delegate-label" className="text-[12px] font-medium text-muted-foreground">
              {t('Label (optional)')}
            </label>
            <input
              id="delegate-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t('e.g. auth-tests, api-refactor')}
              className="h-8 rounded-lg border bg-background px-3 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
            />
          </div>
          {isolation === 'worktree' && worktreeModes.length > 0 && (
            <div className="flex shrink-0 flex-col gap-1">
              <label htmlFor="delegate-mode" className="text-[12px] font-medium text-muted-foreground">
                {t('Permissions')}
              </label>
              <select
                id="delegate-mode"
                aria-label={t('Permissions')}
                value={modeId ?? ''}
                onChange={(e) => setModeId(e.target.value || undefined)}
                className="h-8 max-w-[190px] rounded-lg border bg-background px-2.5 text-[12px] text-foreground outline-none focus:border-primary/60"
              >
                {worktreeModes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {t(m.label)}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Focused subtask instructions */}
        <textarea
          autoFocus
          rows={4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submit()
            }
          }}
          placeholder={t('What should this worker do?')}
          className="scroll-thin w-full resize-y rounded-lg border bg-background px-3 py-2 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />

        <div className="flex items-center justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={closeDelegateDialog}>
            {t('Cancel')}
          </Button>
          <Button size="sm" disabled={!prompt.trim() || !targetProvider || submitting} onClick={() => void submit()}>
            {submitting && <Loader2 className="size-3.5 animate-spin" />}
            {tf('Delegate to {}', targetProvider?.label ?? provider)}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Dialog triggered by `/delegate`, TitleMenu, or Summary panel. */
export function DelegateDialog() {
  useZh()
  const state = useOrchestration((s) => s.delegateDialog)
  if (!state) return null
  return <DelegateDialogBody key={`${state.agent.id}:${state.prompt}`} state={state} />
}
