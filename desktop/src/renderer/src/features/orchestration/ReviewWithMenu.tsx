import { AlertTriangle, ChevronDown, MessageSquareDashed, ScanEye, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf, useZh } from '@/i18n'
import { modelShortLabel } from '@aries/core/mentions'
import { providerAvailable, providerDefaultModel, type Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { usePages } from '../pages/store'
import { Mark } from '../composer/marks'
import {
  closeReviewDialog,
  closeSideChatDialog,
  currentReviewAgent,
  describeRolePermissions,
  notifyShortcutRoleUnavailable,
  openRolesSettings,
  resolveShortcutRole,
  type ReviewDialogState,
  shortcutRoleUnavailableMessage,
  type SideChatDialogState,
  spawnReviewWorker,
  spawnShortcutReview,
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
  const providers = allProviders.filter(providerAvailable)
  const ordered = [
    ...providers.filter((p) => p.id !== currentProvider && p.signedIn),
    ...providers.filter((p) => p.id !== currentProvider && !p.signedIn),
    ...providers.filter((p) => p.id === currentProvider),
  ]
  if (!ordered.length) {
    return <p className="px-2 py-2 text-xs text-muted-foreground">{t('No ready providers available')}</p>
  }
  return (
    <div className="flex flex-col gap-1">
      {ordered.map((p) => {
        const def = providerDefaultModel(p)
        const modelId = def?.id
        const modelText = def ? modelShortLabel(p, def) : modelId
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p.id, modelId)}
            className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-(--hl)"
          >
            <Mark provider={p.id} size={18} />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{p.label}</span>
            {modelText && <span className="max-w-44 truncate text-xs text-muted-foreground">{modelText}</span>}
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

  const binding = resolveShortcutRole(providers, 'review', diagnostics)
  const ready = binding.status === 'ready' ? binding : null
  const perm = ready ? describeRolePermissions(ready.role, ready.provider) : null
  const modeText = perm ? t(perm.modeLabel) : ''
  const writable = !!perm && !perm.isReadOnly
  const title = ready
    ? writable
      ? perm?.workspace === 'shared'
        ? tf(
            'Review changes · @{} ({} · {} · shared workspace, can edit files)',
            ready.role.name,
            ready.provider.label,
            modeText,
          )
        : tf(
            'Review changes · @{} ({} · {} · isolated workspace, can edit files)',
            ready.role.name,
            ready.provider.label,
            modeText,
          )
      : perm?.workspace === 'isolated'
        ? tf('Review changes · @{} ({} · {} · isolated workspace)', ready.role.name, ready.provider.label, modeText)
        : tf('Review changes · @{} ({} · {})', ready.role.name, ready.provider.label, modeText)
    : shortcutRoleUnavailableMessage('review', binding as Exclude<typeof binding, { status: 'ready' }>)
  const ariaLabel = ready && writable ? tf('Review changes · @{} ({})', ready.role.name, modeText) : t('Review changes')

  return (
    <button
      type="button"
      title={title}
      aria-label={ariaLabel}
      disabled={starting}
      onClick={async () => {
        if (binding.status !== 'ready') {
          notifyShortcutRoleUnavailable('review', binding)
          return
        }
        setStarting(true)
        try {
          if (await spawnShortcutReview(agent, undefined, paths)) onStarted?.()
        } finally {
          setStarting(false)
        }
      }}
      className={cn(
        'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors hover:bg-(--hl) disabled:opacity-50',
        writable ? 'text-warning hover:text-warning' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      <ScanEye className="size-(--icon-sm)" />
      {!compact && <span>{t('Review changes')}</span>}
      {!compact && ready && writable && (
        <span className="rounded bg-warning/15 px-1 py-0.5 text-2xs font-medium text-warning">
          @{ready.role.name} · {modeText}
        </span>
      )}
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
          <DialogTitle className="flex items-center gap-2">
            <ScanEye className="size-(--icon-md) text-primary" />
            {t('Review changes with…')}
          </DialogTitle>
          <DialogDescription>
            {t('Runs a one-off read-only review with the selected account so it sees your uncommitted changes.')}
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
            className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-(--hl) hover:text-foreground"
          >
            <ShieldCheck className="size-(--icon-sm) shrink-0 text-primary/80" />
            <span className="min-w-0 flex-1 truncate">
              {t('Read-only')} · {notifyParent ? t('Return result to main') : t('Pause for my review')}
            </span>
            <span className="shrink-0 text-xs">{t('Adjust')}</span>
            <ChevronDown
              className={cn('size-(--icon-sm) shrink-0 transition-transform', showOptions && 'rotate-180')}
            />
          </button>
          {showOptions && (
            <div className="mt-2 flex flex-col gap-2">
              <input
                value={focus}
                onChange={(e) => setFocus(e.target.value)}
                placeholder={t('Optional focus (e.g. edge cases, security)…')}
                className="h-9 w-full rounded-lg border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
              />
              <div className="flex items-center rounded-lg border bg-muted/40 p-0.5 text-xs">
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

export function ReviewPromptDialog() {
  useZh()
  const state = useOrchestration((s) => s.reviewDialog)
  if (!state) return null
  return <ReviewPromptDialogBody key={`${state.agent.id}:${state.focus}`} state={state} />
}

type SideChatTarget = { kind: 'shortcut' } | { kind: 'account'; providerId: string } | null

function SideChatDialogBody({ state }: { state: SideChatDialogState }) {
  const allProviders = useApp((s) => s.providers)
  const diagnostics = usePages((s) => s.diagnostics)
  const providers = allProviders.filter(providerAvailable)
  const binding = resolveShortcutRole(allProviders, 'btw', diagnostics)
  const ready = binding.status === 'ready' ? binding : null
  const [prompt, setPrompt] = useState(state.prompt)
  const [target, setTarget] = useState<SideChatTarget>(() => (ready ? { kind: 'shortcut' } : null))

  const effectiveTarget: SideChatTarget =
    target?.kind === 'shortcut'
      ? ready
        ? target
        : null
      : target?.kind === 'account'
        ? providers.some((p) => p.id === target.providerId)
          ? target
          : null
        : null

  const chosenAccount =
    effectiveTarget?.kind === 'account' ? providers.find((p) => p.id === effectiveTarget.providerId) : undefined
  const shortcutPerm = ready ? describeRolePermissions(ready.role, ready.provider) : null
  const shortcutModeText = shortcutPerm ? t(shortcutPerm.modeLabel) : ''
  const shortcutSharedReadOnly = !!shortcutPerm && shortcutPerm.isReadOnly && shortcutPerm.workspace === 'shared'
  const shortcutIsolatedReadOnly = !!shortcutPerm && shortcutPerm.isReadOnly && shortcutPerm.workspace === 'isolated'
  const shortcutWritable = !!shortcutPerm && !shortcutPerm.isReadOnly
  const usingShortcut = effectiveTarget?.kind === 'shortcut' && !!ready && !!shortcutPerm

  const title = usingShortcut
    ? shortcutSharedReadOnly
      ? t('Read-only side chat (/btw)')
      : tf('Side chat · @{}', ready.role.name)
    : chosenAccount
      ? t('Read-only side chat (/btw)')
      : t('Side chat · /btw')

  const description = usingShortcut
    ? shortcutSharedReadOnly
      ? t('Ask a quick question in this workspace without modifying files or polluting the main thread.')
      : shortcutIsolatedReadOnly
        ? tf('Uses @{} ({}) in an isolated copy without touching this workspace.', ready.role.name, shortcutModeText)
        : shortcutPerm.workspace === 'shared'
          ? tf(
              'Uses @{} ({}) directly in this workspace — this role can modify files.',
              ready.role.name,
              shortcutModeText,
            )
          : tf('Uses @{} ({}) in an isolated workspace — this role can edit files.', ready.role.name, shortcutModeText)
    : chosenAccount
      ? t('One-off read-only side chat with the selected account without modifying files or polluting the main thread.')
      : t('Ask a quick side question without polluting the main thread.')

  const submitLabel = usingShortcut
    ? tf('Ask @{}', ready.role.name)
    : chosenAccount
      ? tf('Ask {}', chosenAccount.label)
      : t('Select an account')

  const submit = () => {
    const q = prompt.trim()
    if (!q || !effectiveTarget) return
    closeSideChatDialog()
    if (effectiveTarget.kind === 'shortcut') {
      void spawnSideChat(state.agent, q)
      return
    }
    const chosenModel =
      effectiveTarget.providerId !== state.agent.provider ? providerDefaultModel(chosenAccount)?.id : state.agent.model
    void spawnSideChat(state.agent, q, effectiveTarget.providerId, chosenModel)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && closeSideChatDialog()}>
      <DialogContent className="w-[min(92vw,600px)] gap-4 sm:max-w-none" data-testid="side-chat-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageSquareDashed
              className={cn('size-(--icon-md)', usingShortcut && shortcutWritable ? 'text-warning' : 'text-primary')}
            />
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {!ready && (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-warning/35 bg-warning/8 px-3 py-2.5 text-xs text-foreground"
            data-testid="side-chat-missing-role"
          >
            <AlertTriangle className="mt-0.5 size-(--icon-sm) shrink-0 text-warning" />
            <div className="min-w-0 flex-1 leading-relaxed">
              {binding.status === 'unavailable'
                ? tf(
                    'The role assigned to /btw (@{}) uses an unavailable provider ({}). Reassign it in Settings → Roles, or choose an account below for a one-off read-only side chat.',
                    binding.role.name,
                    binding.provider.label,
                  )
                : t(
                    'No role is assigned to /btw. Assign one in Settings → Roles, or choose an account below for a one-off read-only side chat.',
                  )}
            </div>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="shrink-0"
              onClick={() => {
                closeSideChatDialog()
                openRolesSettings()
              }}
            >
              {t('Open Roles')}
            </Button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {ready && (
            <>
              <button
                type="button"
                onClick={() => setTarget({ kind: 'shortcut' })}
                data-testid="side-chat-shortcut-role"
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                  usingShortcut
                    ? shortcutWritable
                      ? 'border-warning/70 bg-warning/12 font-medium text-foreground'
                      : 'border-primary/60 bg-primary/10 font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-(--hl)',
                )}
              >
                {ready.role.icon ? (
                  <span aria-hidden>{ready.role.icon}</span>
                ) : (
                  <Mark provider={ready.provider.id} size={14} />
                )}
                <span>@{ready.role.name}</span>
                <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                  {t('Default')}
                </span>
              </button>
              {providers.length > 0 && <div className="mx-0.5 h-4 w-px bg-border" />}
            </>
          )}
          {providers.map((p) => {
            const active = effectiveTarget?.kind === 'account' && effectiveTarget.providerId === p.id
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setTarget({ kind: 'account', providerId: p.id })}
                data-testid={`side-chat-account-${p.id}`}
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                  active
                    ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                    : 'border-border text-muted-foreground hover:bg-(--hl)',
                )}
              >
                <Mark provider={p.id} size={14} />
                <span>{p.label}</span>
              </button>
            )
          })}
        </div>

        {usingShortcut && (
          <div
            className={cn(
              'flex flex-wrap items-center gap-1.5 rounded-xl border px-3 py-2 text-xs',
              shortcutWritable
                ? 'border-warning/35 bg-warning/8 text-foreground'
                : 'border-border/60 bg-muted/30 text-muted-foreground',
            )}
            data-testid="side-chat-role-info"
          >
            {shortcutWritable ? (
              <AlertTriangle className="size-(--icon-sm) shrink-0 text-warning" />
            ) : shortcutSharedReadOnly ? (
              <ShieldCheck className="size-(--icon-sm) shrink-0 text-primary/80" />
            ) : (
              <MessageSquareDashed className="size-(--icon-sm) shrink-0 text-muted-foreground" />
            )}
            <span className="font-medium text-foreground">@{ready.role.name}</span>
            <span>· {ready.provider.label}</span>
            <span>
              · {t('Mode')}: {shortcutModeText}
            </span>
            {shortcutWritable ? (
              <span className="font-medium text-warning">
                · {shortcutPerm.workspace === 'shared' ? t('Shared workspace') : t('Isolated')}
              </span>
            ) : shortcutIsolatedReadOnly ? (
              <span>· {t('Isolated')}</span>
            ) : null}
          </div>
        )}

        {chosenAccount && (
          <div className="flex items-center gap-1.5 rounded-xl border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <ShieldCheck className="size-(--icon-sm) shrink-0 text-primary/80" />
            <span>
              {t('One-off read-only')} · {chosenAccount.label}
            </span>
          </div>
        )}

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
          className="scroll-thin min-h-[108px] w-full resize-y rounded-xl border bg-background px-3.5 py-2.5 text-base leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
        />
        <div className="flex justify-end gap-2.5">
          <Button variant="secondary" size="sm" className="h-8 px-3.5 text-sm" onClick={closeSideChatDialog}>
            {t('Cancel')}
          </Button>
          <Button
            size="sm"
            className="h-8 px-4 text-sm"
            disabled={!prompt.trim() || !effectiveTarget}
            onClick={submit}
            data-testid="side-chat-submit-btn"
          >
            {submitLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function SideChatDialog() {
  useZh()
  const state = useOrchestration((s) => s.sideChatDialog)
  if (!state) return null
  return <SideChatDialogBody key={`${state.agent.id}:${state.prompt}`} state={state} />
}
