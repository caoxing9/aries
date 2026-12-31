import {
  AlertTriangle,
  Check,
  ChevronDown,
  FolderOutput,
  GitBranch,
  Loader2,
  Paperclip,
  Route,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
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
import { fullAccess, resolveDefaultMode } from '../composer/controls'
import { roleSummaryParts } from '../pages/rolesLib'
import { useSettings } from '@/store/settings'
import { refreshGit, useReview } from '../review/store'
import {
  closeDelegateDialog,
  type ConfiguredAgentRole,
  type ContextMode,
  type DelegateDialogState,
  defaultOtherProvider,
  previewRoute,
  resolveDelegateRoleState,
  type RoutePreview,
  spawnDelegatedWorkers,
  useOrchestration,
} from './store'

function DelegateDialogBody({ state }: { state: DelegateDialogState }) {
  const allProviders = useApp((s) => s.providers)
  const boards = useApp((s) => s.boards)
  const providers = useMemo(() => allProviders.filter(providerAvailable), [allProviders])
  const workspace = useApp((s) => (state.agent.workspaceId ? s.workspaces[state.agent.workspaceId] : undefined))
  const cwd = workspace?.directory || state.agent.cwd || ''
  const gitStatus = useReview((s) => (cwd ? s.status[cwd] : undefined))
  const gitChanges = useReview((s) => (cwd ? s.changes[cwd] : undefined))

  useEffect(() => {
    if (cwd && gitStatus === undefined) refreshGit(cwd)
  }, [cwd, gitStatus])

  const isGit =
    gitStatus?.isGit === true ||
    (gitStatus?.isGit !== false &&
      (workspace?.kind === 'worktree' || workspace?.kind === 'local_checkout' || !!workspace?.branch))
  const hasGitChanges =
    isGit &&
    (!!gitStatus?.dirty ||
      (gitChanges?.files.length ?? 0) > 0 ||
      (workspace?.additions ?? 0) > 0 ||
      (workspace?.deletions ?? 0) > 0)

  const ordered = useMemo(
    () => [
      ...providers.filter((p) => p.id !== state.agent.provider && p.signedIn),
      ...providers.filter((p) => p.id !== state.agent.provider && !p.signedIn),
      ...providers.filter((p) => p.id === state.agent.provider),
    ],
    [providers, state.agent.provider],
  )

  const initialSelected = useMemo(() => {
    if (state.defaultProviders && state.defaultProviders.length > 0) {
      const valid = Array.from(new Set(state.defaultProviders.filter((id) => ordered.some((p) => p.id === id))))
      if (valid.length > 0) return valid
    }
    const fallback = defaultOtherProvider(state.agent.provider)
    const first = ordered.find((p) => p.id === (fallback?.provider ?? state.agent.provider)) ?? ordered[0]
    return first ? [first.id] : []
  }, [ordered, state.agent.provider, state.defaultProviders])

  const [autoRoute, setAutoRoute] = useState(state.autoRoute === true)
  const [routeStrategy, setRouteStrategy] = useState<'different_provider' | 'different_family'>(
    state.autoRouteStrategy ?? 'different_family',
  )
  const [preferQuota, setPreferQuota] = useState(true)
  const [routePreview, setRoutePreview] = useState<RoutePreview | null>(null)
  const [routeLoading, setRouteLoading] = useState(false)
  const [routeError, setRouteError] = useState<string | null>(null)
  const routeSeq = useRef(0)

  const [selectedProviders, setSelectedProviders] = useState<string[]>(initialSelected)
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, string | undefined>>(() => {
    const init: Record<string, string | undefined> = {}
    for (const p of ordered) {
      const def = providerDefaultModel(p)
      init[p.id] = def?.id
    }
    return init
  })
  const roles = useMemo(() => ordered.flatMap((p) => (p.roles ?? []) as ConfiguredAgentRole[]), [ordered])
  const [roleId, setRoleId] = useState('')
  const activeRole = roles.find((role) => role.id === roleId)
  const activeRoleProvider = activeRole ? ordered.find((p) => p.id === activeRole.provider) : undefined
  const roleSummary = activeRole ? roleSummaryParts(activeRole, ordered, t, tf) : null

  const attachments = state.attachments ?? []
  const hasAttachments = attachments.length > 0
  const [contextMode, setContextMode] = useState<ContextMode>(() => {
    if (state.contextMode) return state.contextMode
    return hasAttachments ? 'attach' : 'clean'
  })
  const [isolation, setIsolation] = useState<'isolated' | 'readonly'>(
    state.isolation ?? (hasAttachments ? 'readonly' : 'isolated'),
  )
  const [notifyParent, setNotifyParent] = useState<boolean>(state.notifyParent ?? !hasAttachments)
  const [label, setLabel] = useState(state.label ?? '')
  const [prompt, setPrompt] = useState(state.prompt)
  const [showOptions, setShowOptions] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!autoRoute) {
      setRoutePreview(null)
      setRouteError(null)
      setRouteLoading(false)
      return
    }
    const seq = ++routeSeq.current
    setRouteLoading(true)
    setRouteError(null)
    previewRoute(state.agent, { strategy: routeStrategy, preferQuota })
      .then((res) => {
        if (seq !== routeSeq.current) return
        setRoutePreview(res)
        setRouteError(null)
      })
      .catch((err) => {
        if (seq !== routeSeq.current) return
        setRoutePreview(null)
        setRouteError((err as Error).message || t('No matching provider available'))
      })
      .finally(() => {
        if (seq === routeSeq.current) setRouteLoading(false)
      })
  }, [autoRoute, preferQuota, routeStrategy, state.agent])

  const roleState = resolveDelegateRoleState({
    role: activeRole,
    provider: activeRoleProvider,
    userIsolation: isolation,
    userContextMode: contextMode,
    userNotifyParent: notifyParent,
    hasGitChanges,
  })
  const effectiveContextMode = roleState.contextMode
  const effectiveIsolation = roleState.isolation
  const effectiveNotifyParent = roleState.notifyParent
  const includeAttachments = attachments.length > 0 && (effectiveContextMode === 'attach' || contextMode === 'attach')

  const toggleProvider = (id: string) => {
    setRoleId('')
    setAutoRoute(false)
    setSelectedProviders((prev) => {
      if (prev.includes(id)) {
        if (prev.length <= 1) return prev
        return prev.filter((p) => p !== id)
      }
      return [...prev, id]
    })
  }

  const primaryProvider = ordered.find((p) => p.id === selectedProviders[0]) ?? ordered[0]
  const singleMode = !autoRoute && selectedProviders.length === 1 && !!primaryProvider
  const singleModels = singleMode ? primaryProvider.models : []
  const rootBoardId = state.agent.lineage?.rootAgentId || state.agent.id
  const board = boards[rootBoardId]

  const canSubmit =
    !!prompt.trim() &&
    (!roleId || !!activeRole) &&
    !submitting &&
    (autoRoute ? !routeLoading && !!routePreview && !routeError : selectedProviders.length > 0)

  const submit = async () => {
    const q = prompt.trim()
    if (!q || !canSubmit) return
    setSubmitting(true)
    const context = {
      mode: effectiveContextMode,
      ...(includeAttachments ? { attachments } : {}),
      ...(effectiveContextMode === 'diff' && !activeRole?.context ? { includeDiff: true } : {}),
    }
    const created = await spawnDelegatedWorkers(state.agent, {
      prompt: q,
      label: label.trim() || (activeRole ? activeRole.name + ' · ' + q.slice(0, 42) : undefined),
      isolation: effectiveIsolation,
      notifyParent: effectiveNotifyParent,
      context,
      ...(autoRoute
        ? { route: { strategy: routeStrategy, preferQuota } }
        : {
            targets: selectedProviders.map((pid) => ({
              provider: pid,
              model: modelsByProvider[pid],
              agentRoleId: activeRole?.id,
              role: activeRole,
              modeId: activeRole
                ? undefined
                : pid === state.agent.provider
                  ? state.agent.modeId
                  : resolveDefaultMode(
                      providers.find((p) => p.id === pid),
                      useSettings.getState().defaultPermission,
                    ),
            })),
          }),
    })
    setSubmitting(false)
    if (created.length > 0) closeDelegateDialog()
  }

  const activeRoleDisplay = activeRole ? [activeRole.icon, `@${activeRole.name}`].filter(Boolean).join(' ') : ''
  const submitLabel = autoRoute
    ? routePreview
      ? tf('Auto-route to {}', routePreview.label)
      : t('Auto-route')
    : activeRole
      ? tf('Delegate to {}', activeRoleDisplay)
      : selectedProviders.length > 1
        ? tf('Run in {} models', selectedProviders.length)
        : tf('Delegate to {}', primaryProvider?.label ?? selectedProviders[0] ?? '')

  const contextOptions: { id: ContextMode; label: string }[] = [
    { id: 'clean', label: t('Clean') },
    { id: 'brief', label: t('Brief') },
    ...(hasAttachments ? [{ id: 'attach' as const, label: t('Attached') }] : []),
    ...(hasGitChanges || effectiveContextMode === 'diff' ? [{ id: 'diff' as const, label: t('Changes diff') }] : []),
    ...(effectiveContextMode === 'fork' ? [{ id: 'fork' as const, label: t('Fork') }] : []),
  ]

  const roleModeText = roleState.rolePerm ? t(roleState.rolePerm.modeLabel) : ''
  const roleSharedWritable = activeRole?.workspace === 'shared' && !roleState.roleForcesReadonly
  const isolationSummary =
    roleState.workspaceKind === 'readonly'
      ? t('Read-only')
      : roleState.workspaceKind === 'shared-writable'
        ? tf('Shared workspace ({})', roleModeText)
        : isGit
          ? t('Isolated worktree')
          : t('Isolated folder')
  const contextSummary =
    effectiveContextMode === 'attach'
      ? t('Attached')
      : effectiveContextMode === 'brief'
        ? t('Brief')
        : effectiveContextMode === 'diff'
          ? t('Changes diff')
          : effectiveContextMode === 'fork'
            ? t('Fork')
            : t('Clean')
  const deliverySummary = effectiveNotifyParent ? t('Return result to main') : t('Pause for my review')
  const optionsSummary = `${isolationSummary} · ${contextSummary} · ${deliverySummary}`

  return (
    <Dialog open onOpenChange={(open) => !open && closeDelegateDialog()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[88vh] w-[min(92vw,680px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        data-testid="delegate-dialog"
      >
        <DialogHeader className="shrink-0 gap-1.5 px-6 pt-5 pb-3">
          <div className="flex items-center justify-between gap-3">
            <DialogTitle className="flex min-w-0 items-center gap-2">
              <Sparkles className="size-(--icon-md) shrink-0 text-primary" />
              <span className="truncate">{state.title || t('Ask another model')}</span>
            </DialogTitle>
            <DialogCloseButton className="-mr-1.5" />
          </div>
          <DialogDescription>
            {t('Runs beside this conversation without interrupting your current thread.')}
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-1">
          <div className="flex flex-col gap-2">
            {roles.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <label className="shrink-0 text-sm text-muted-foreground" htmlFor="delegate-role">
                    {t('Role')}
                  </label>
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <select
                      id="delegate-role"
                      className="h-8 w-full min-w-0 appearance-none rounded-lg border border-input bg-background pr-8 pl-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
                      value={roleId}
                      onChange={(event) => {
                        const id = event.currentTarget.value
                        const role = roles.find((r) => r.id === id)
                        setRoleId(id)
                        if (role) {
                          setAutoRoute(false)
                          setSelectedProviders([role.provider])
                        }
                      }}
                    >
                      <option value="">{t('No role')}</option>
                      {roles.map((r) => {
                        const handle = [r.icon, `@${r.name}`].filter(Boolean).join(' ')
                        const providerName = ordered.find((p) => p.id === r.provider)?.label
                        return (
                          <option key={r.id} value={r.id}>
                            {providerName ? `${handle} · ${providerName}` : handle}
                          </option>
                        )
                      })}
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-2.5 size-(--icon-sm) text-muted-foreground" />
                  </div>
                </div>

                {activeRole && roleSummary && (
                  <div
                    className="flex flex-col gap-1.5 rounded-xl border border-primary/20 bg-primary/5 px-3 py-2.5 text-xs"
                    data-testid="delegate-role-summary"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Mark provider={activeRole.provider} size={15} />
                      {activeRole.icon && <span aria-hidden>{activeRole.icon}</span>}
                      <span className="font-medium text-foreground">@{activeRole.name}</span>
                      <span className="text-muted-foreground">· {roleSummary.providerLabel}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'rounded-md border border-border/60 bg-background/85 px-2 py-0.5 text-foreground/90',
                          roleSummary.modelUnknown && 'font-mono',
                        )}
                      >
                        {t('Model')}: {roleSummary.modelLabel}
                      </span>
                      {roleSummary.thinkingLabel && (
                        <span className="rounded-md border border-border/60 bg-background/85 px-2 py-0.5 text-foreground/90">
                          {t('Thinking level')}: {roleSummary.thinkingLabel}
                        </span>
                      )}
                      {roleSummary.modeLabel && (
                        <span
                          className={cn(
                            'rounded-md border border-border/60 bg-background/85 px-2 py-0.5',
                            roleSummary.modeIdEffective && fullAccess(roleSummary.modeIdEffective)
                              ? 'text-warning'
                              : 'text-foreground/90',
                          )}
                        >
                          {t('Mode')}: {roleSummary.modeLabel}
                        </span>
                      )}
                      {activeRole.workspace && (
                        <span
                          className={cn(
                            'rounded-md border border-border/60 bg-background/85 px-2 py-0.5',
                            roleState.workspaceKind === 'shared-writable' ? 'text-warning' : 'text-foreground/90',
                          )}
                        >
                          {t('Workspace')}:{' '}
                          {activeRole.workspace === 'shared'
                            ? roleState.roleForcesReadonly
                              ? t('Shared (read-only)')
                              : t('Shared workspace')
                            : t('Isolated')}
                        </span>
                      )}
                      {activeRole.context && (
                        <span className="rounded-md border border-border/60 bg-background/85 px-2 py-0.5 text-foreground/90">
                          {t('Context')}: {contextSummary}
                        </span>
                      )}
                      {activeRole.notifyParent !== undefined && (
                        <span className="rounded-md border border-border/60 bg-background/85 px-2 py-0.5 text-foreground/90">
                          {t('Delivery')}: {deliverySummary}
                        </span>
                      )}
                    </div>
                    {roleState.workspaceKind === 'shared-writable' && (
                      <p className="flex items-center gap-1 text-xs text-warning">
                        <AlertTriangle className="size-(--icon-xs) shrink-0" />
                        <span>
                          {tf(
                            'This role runs directly in your workspace with {} permissions. Choose Read-only in Adjust to restrict this run.',
                            roleModeText,
                          )}
                        </span>
                      </p>
                    )}
                    {activeRole.description && (
                      <p className="line-clamp-2 text-xs text-muted-foreground">{activeRole.description}</p>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setRoleId('')
                  setAutoRoute((v) => !v)
                }}
                data-testid="delegate-autoroute-toggle"
                className={cn(
                  'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                  autoRoute
                    ? 'border-primary bg-primary/12 font-medium text-primary'
                    : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                )}
              >
                <Route className="size-(--icon-sm)" />
                <span>{t('Auto-route')}</span>
              </button>
              <div className="mx-0.5 h-4 w-px bg-border" />
              {ordered.map((p) => {
                const selected = !autoRoute && selectedProviders.includes(p.id)
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => toggleProvider(p.id)}
                    data-testid={`delegate-provider-${p.id}`}
                    aria-pressed={selected}
                    className={cn(
                      'flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors',
                      selected
                        ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                        : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                    )}
                  >
                    <Mark provider={p.id} size={14} />
                    <span>{p.label}</span>
                    {selected && selectedProviders.length > 1 && <Check className="size-(--icon-sm) text-primary" />}
                  </button>
                )
              })}
              {!autoRoute && selectedProviders.length > 1 && (
                <span className="ml-auto rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
                  {tf('Parallel · {} models', selectedProviders.length)}
                </span>
              )}
            </div>

            {autoRoute && (
              <div
                className="flex items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 px-3 py-2 text-sm"
                data-testid="delegate-autoroute-panel"
              >
                {routeLoading ? (
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Loader2 className="size-(--icon-sm) animate-spin" />
                    {t('Auto-routing…')}
                  </span>
                ) : routeError ? (
                  <span className="flex items-center gap-1.5 text-(--danger)">
                    <AlertTriangle className="size-(--icon-sm) shrink-0" />
                    <span>{routeError}</span>
                  </span>
                ) : routePreview ? (
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Mark provider={routePreview.provider} size={16} />
                    <span className="font-medium text-foreground">{routePreview.label}</span>
                    {routePreview.model && (
                      <span className="rounded bg-background/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                        {routePreview.model}
                      </span>
                    )}
                    {routePreview.reason && (
                      <span className="truncate text-xs text-muted-foreground">· {routePreview.reason}</span>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {includeAttachments && (
            <div
              className="flex items-start gap-2.5 rounded-xl border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="delegate-attached-preview"
            >
              <Paperclip className="mt-0.5 size-(--icon-md) shrink-0 text-primary" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium text-foreground">
                  {tf(attachments.length === 1 ? '{} attachment' : '{} attachments', attachments.length)}
                </span>
                {attachments.slice(0, 3).map((att, idx) => {
                  const boardItem = att.kind === 'board' ? board?.items.find((it) => it.id === att.itemId) : undefined
                  return (
                    <span key={idx} className="truncate">
                      {att.kind === 'message'
                        ? `${att.label ? `${att.label}: ` : ''}${att.text.replace(/\s+/g, ' ').slice(0, 140)}`
                        : att.kind === 'file'
                          ? att.path.split('/').slice(-2).join('/')
                          : boardItem
                            ? `${t('Shared note')}: ${boardItem.title}`
                            : `${t('Shared note')}: ${att.itemId}`}
                    </span>
                  )
                })}
              </div>
            </div>
          )}

          <textarea
            autoFocus
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void submit()
              }
            }}
            placeholder={
              !autoRoute && selectedProviders.length > 1
                ? t('What should these models do?')
                : t('What should this model help with?')
            }
            className="scroll-thin min-h-[132px] w-full resize-y rounded-xl border bg-background px-3.5 py-2.5 text-base leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
          />

          <div className="flex flex-col overflow-hidden rounded-xl border bg-muted/20">
            <button
              type="button"
              onClick={() => setShowOptions((v) => !v)}
              data-testid="delegate-options-toggle"
              className="flex items-center gap-2 px-3.5 py-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
            >
              <SlidersHorizontal className="size-(--icon-sm) shrink-0 text-primary/80" />
              <span className="min-w-0 flex-1 truncate">{optionsSummary}</span>
              <span className="flex shrink-0 items-center gap-1 font-medium text-foreground">
                {t('Adjust')}
                <ChevronDown className={cn('size-(--icon-sm) transition-transform', showOptions && 'rotate-180')} />
              </span>
            </button>

            {showOptions && (
              <div
                className="flex flex-col gap-3.5 border-t bg-background/60 px-3.5 py-3.5"
                data-testid="delegate-options-panel"
              >
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={roleState.roleForcesReadonly}
                    onClick={() => setIsolation('isolated')}
                    data-testid="delegate-isolation-isolated"
                    className={cn(
                      'flex flex-col gap-1 rounded-xl border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                      roleState.workspaceKind !== 'readonly'
                        ? roleSharedWritable
                          ? 'border-warning/60 bg-warning/8'
                          : 'border-primary/60 bg-primary/8'
                        : 'border-border hover:bg-(--hl)',
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      {roleSharedWritable ? (
                        <AlertTriangle className="size-(--icon-sm) text-warning" />
                      ) : isGit ? (
                        <GitBranch className="size-(--icon-sm) text-primary" />
                      ) : (
                        <FolderOutput className="size-(--icon-sm) text-primary" />
                      )}
                      {roleSharedWritable
                        ? t('Shared workspace')
                        : isGit
                          ? t('Isolated worktree')
                          : t('Isolated folder')}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {roleSharedWritable && activeRole
                        ? tf('Runs directly in this workspace with @{} ({})', activeRole.name, roleModeText)
                        : roleState.roleForcesReadonly && activeRole
                          ? tf('Configured as shared read-only by @{}', activeRole.name)
                          : isGit
                            ? t('Edits on a separate branch; apply back when ready')
                            : t('Writes to a separate output folder; copy files back when ready')}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsolation('readonly')}
                    data-testid="delegate-isolation-readonly"
                    className={cn(
                      'flex flex-col gap-1 rounded-xl border px-3 py-2 text-left transition-colors',
                      roleState.workspaceKind === 'readonly'
                        ? 'border-primary/60 bg-primary/8'
                        : 'border-border hover:bg-(--hl)',
                    )}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <ShieldCheck className="size-(--icon-sm) text-primary" />
                      {t('Read-only')}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {t('Inspects files without modifying the workspace')}
                    </span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-0.5 text-xs font-medium text-muted-foreground">{t('Context')}</span>
                    {contextOptions.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={roleState.contextLockedByRole}
                        onClick={() => setContextMode(opt.id)}
                        data-testid={`delegate-context-${opt.id}`}
                        className={cn(
                          'h-7 rounded-md border px-2.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-65',
                          effectiveContextMode === opt.id
                            ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                            : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                    {roleState.contextLockedByRole && activeRole && (
                      <span className="text-2xs text-muted-foreground">{tf('From @{}', activeRole.name)}</span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <div className="flex items-center rounded-lg border bg-muted/40 p-0.5 text-xs">
                      <button
                        type="button"
                        disabled={roleState.notifyLockedByRole}
                        onClick={() => setNotifyParent(true)}
                        data-testid="delegate-notify-true"
                        className={cn(
                          'rounded-md px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-65',
                          effectiveNotifyParent
                            ? 'bg-background font-medium text-foreground shadow-xs'
                            : 'text-muted-foreground',
                        )}
                      >
                        {t('Return result to main')}
                      </button>
                      <button
                        type="button"
                        disabled={roleState.notifyLockedByRole}
                        onClick={() => setNotifyParent(false)}
                        data-testid="delegate-notify-false"
                        className={cn(
                          'rounded-md px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-65',
                          !effectiveNotifyParent
                            ? 'bg-background font-medium text-foreground shadow-xs'
                            : 'text-muted-foreground',
                        )}
                      >
                        {t('Pause for my review')}
                      </button>
                    </div>
                    {roleState.notifyLockedByRole && activeRole && (
                      <span className="text-2xs text-muted-foreground">{tf('From @{}', activeRole.name)}</span>
                    )}
                  </div>
                </div>

                {autoRoute ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {(['different_family', 'different_provider'] as const).map((strat) => (
                      <button
                        key={strat}
                        type="button"
                        onClick={() => setRouteStrategy(strat)}
                        className={cn(
                          'rounded-md border px-2.5 py-1 text-xs transition-colors',
                          routeStrategy === strat
                            ? 'border-primary/60 bg-primary/10 font-medium text-foreground'
                            : 'border-border text-muted-foreground hover:bg-(--hl) hover:text-foreground',
                        )}
                      >
                        {strat === 'different_family' ? t('Different family') : t('Different provider')}
                      </button>
                    ))}
                    <label className="ml-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
                      <input
                        type="checkbox"
                        checked={preferQuota}
                        onChange={(e) => setPreferQuota(e.target.checked)}
                        className="size-3.5 accent-primary"
                      />
                      <span>{t('Prefer highest quota')}</span>
                    </label>
                  </div>
                ) : selectedProviders.length > 1 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {selectedProviders.map((pid) => {
                      const p = ordered.find((x) => x.id === pid)
                      if (!p || p.models.length <= 1) return null
                      return (
                        <div key={pid} className="flex items-center gap-1.5">
                          <Mark provider={pid} size={14} />
                          <select
                            aria-label={`${p.label} ${t('Model')}`}
                            value={modelsByProvider[pid] ?? ''}
                            onChange={(e) =>
                              setModelsByProvider((prev) => ({ ...prev, [pid]: e.target.value || undefined }))
                            }
                            className="h-8 max-w-[210px] rounded-lg border bg-background px-2 text-xs text-foreground outline-none focus:border-primary/60"
                          >
                            {p.models.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-end gap-2.5">
                    {activeRole && roleSummary ? (
                      <span className="text-xs text-muted-foreground">
                        {[
                          roleSummary.providerLabel,
                          roleSummary.modelLabel,
                          roleSummary.thinkingLabel,
                          roleSummary.modeLabel,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    ) : (
                      singleMode &&
                      singleModels.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <label htmlFor="delegate-model" className="text-xs font-medium text-muted-foreground">
                            {t('Model')}
                          </label>
                          <select
                            id="delegate-model"
                            aria-label={t('Model')}
                            value={modelsByProvider[primaryProvider.id] ?? ''}
                            onChange={(e) =>
                              setModelsByProvider((prev) => ({
                                ...prev,
                                [primaryProvider.id]: e.target.value || undefined,
                              }))
                            }
                            className="h-8 max-w-[240px] rounded-lg border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary/60"
                          >
                            {singleModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      )
                    )}
                  </div>
                )}

                <div className="flex flex-col gap-1">
                  <label htmlFor="delegate-label" className="text-xs font-medium text-muted-foreground">
                    {t('Label (optional)')}
                  </label>
                  <input
                    id="delegate-label"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    placeholder={t('e.g. auth-tests, api-refactor')}
                    className="h-8 rounded-lg border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2.5 px-6 pt-3 pb-5">
          <Button variant="secondary" size="sm" className="h-8 px-3.5 text-sm" onClick={closeDelegateDialog}>
            {t('Cancel')}
          </Button>
          <Button
            size="sm"
            className="h-8 px-4 text-sm"
            disabled={!canSubmit}
            onClick={() => void submit()}
            data-testid="delegate-submit-btn"
          >
            {submitting && <Loader2 className="size-(--icon-sm) animate-spin" />}
            {submitLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function DelegateDialog() {
  useZh()
  const state = useOrchestration((s) => s.delegateDialog)
  if (!state) return null
  const key = [
    state.agent.id,
    state.title ?? '',
    state.contextMode ?? '',
    state.attachments?.length ?? 0,
    state.prompt,
  ].join(':')
  return <DelegateDialogBody key={key} state={state} />
}
