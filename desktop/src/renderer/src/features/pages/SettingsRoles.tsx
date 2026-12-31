import {
  ArrowRightLeft,
  Bell,
  Brain,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  FolderGit2,
  Laptop,
  ListTodo,
  Lock,
  PenLine,
  Plus,
  RotateCcw,
  ShieldOff,
  Slash,
  SmilePlus,
  Trash2,
  TriangleAlert,
  Users,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  type AgentRole,
  type AgentRoleContext,
  type AgentRoleShortcut,
  type AgentRoleWorkspace,
  agentRolesOf,
  providerAvailable,
  providerDefaultModel,
} from '@aries/core/model'
import { Badge, ErrorLine, Input, Spinner, Textarea } from '@/components/blocks'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Empty as UIEmpty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { plural, t, tf, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { notify, useApp } from '@/store/app'
import { fullAccess } from '../composer/controls'
import { Mark } from '../composer/marks'
import { useHosts } from '../hosts/store'
import {
  defaultRoleMode,
  defaultRoleThinking,
  draftForExistingRole,
  draftForNewRole,
  removeRole,
  ROLE_EMOJIS,
  roleContextHint,
  type RoleDraft,
  roleFromDraft,
  roleModeHint,
  roleNameProblem,
  type RoleNotifyDraft,
  roleNotifyParentHint,
  roleShortcutHint,
  roleSummaryParts,
  roleThinkingOptions,
  roleWithShortcut,
  roleWorkspaceHint,
  selectableModelsForRole,
  switchRoleModel,
  switchRoleProvider,
  takenRoleNames,
  upsertRole,
} from './rolesLib'
import { SCard, useSettingsHighlight } from './settingsKit'
import { configAt, configPatch, loadConfig, patchConfig, usePages } from './store'

const modeIconOf = (id: string | undefined) => {
  if (!id) return Lock
  const lower = id.toLowerCase()
  if (fullAccess(id)) return ShieldOff
  if (lower.includes('accept') || lower.includes('edit') || lower.includes('auto')) return PenLine
  if (lower.includes('plan')) return ListTodo
  return Lock
}

function useCurrentHostLabel(): string {
  const hostsState = useHosts((s) => s.state)
  const conn = useApp((s) => s.conn)
  const all = [...(hostsState?.spaces ?? []), ...(hostsState?.hosts ?? [])]
  const current = all.find((h) => h.current)
  if (current) return current.kind === 'mac' ? t('This Mac') : current.name
  if (conn.status === 'open' && conn.hostname) return conn.hostname
  return t('This computer')
}

export function RolesSection() {
  useZh()
  const config = usePages((s) => s.config)
  const configError = usePages((s) => s.configError)
  const providers = useApp((s) => s.providers)
  const conn = useApp((s) => s.conn)
  const hostCurrent = useHosts((s) => s.state?.current ?? null)
  const connHost = conn.status === 'open' ? conn.hostname : null
  const [dialog, setDialog] = useState<{ mode: 'new' } | { mode: 'edit'; role: AgentRole } | null>(null)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const prevScope = useRef<{ host: string | null; hostname: string | null }>({ host: hostCurrent, hostname: connHost })

  useEffect(() => {
    const prev = prevScope.current
    const hostChanged = prev.host !== hostCurrent
    const daemonChanged = prev.hostname !== null && connHost !== null && prev.hostname !== connHost
    if (hostChanged || daemonChanged) {
      setDialog(null)
      setConfirmRestore(false)
    }
    prevScope.current = { host: hostCurrent, hostname: connHost ?? prev.hostname }
  }, [hostCurrent, connHost])

  const highlighted = useSettingsHighlight()
  const listRef = useRef<HTMLDivElement>(null)
  const activeHighlight = highlighted === 'agent-roles'
  useEffect(() => {
    if (!activeHighlight) return
    const timer = window.setTimeout(() => {
      listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [activeHighlight])

  const roles = useMemo(() => agentRolesOf(configAt(config, '/orchestration/roles')), [config])
  const canMutate = config !== null && conn.status === 'open'

  const restoreDefaults = async () => {
    if (restoring || !canMutate) return
    const beforeIds = new Set(
      agentRolesOf(configAt(usePages.getState().config, '/orchestration/roles')).map((r) => r.id),
    )
    setRestoring(true)
    const ok = await patchConfig({ restoreDefaultRoles: true }, 'Could not restore default roles')
    setRestoring(false)
    setConfirmRestore(false)
    if (!ok) return
    const afterRoles = agentRolesOf(configAt(usePages.getState().config, '/orchestration/roles'))
    const added = afterRoles.filter((r) => !beforeIds.has(r.id)).length
    notify(
      added > 0
        ? plural(added, 'Restored {} default role', 'Restored {} default roles')
        : t('All default roles are already present'),
    )
  }

  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-[200px] flex-1 flex-col gap-1.5">
          <h1 className="text-2xl font-semibold">{t('Roles')}</h1>
          <p className="text-sm text-muted-foreground">
            {t('Set up reusable roles and mention them with @ in any conversation.')}
          </p>
        </div>
        {roles.length > 0 && (
          <div className="mt-0.5 flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!canMutate || restoring}
              onClick={() => setConfirmRestore(true)}
              data-testid="restore-default-roles-btn"
            >
              {restoring ? <Spinner className="size-(--icon-sm)" /> : <RotateCcw />}
              {t('Restore defaults')}
            </Button>
            <Button
              size="sm"
              disabled={!canMutate || restoring}
              onClick={() => setDialog({ mode: 'new' })}
              data-testid="add-role-btn"
            >
              <Plus />
              {t('Add role')}
            </Button>
          </div>
        )}
      </header>

      <div
        ref={listRef}
        id="setting-agent-roles"
        className={cn('rounded-xl transition-colors duration-300', activeHighlight && 'ring-2 ring-ring/40')}
      >
        {configError && !config ? (
          <ErrorLine message={configError} onRetry={() => void loadConfig()} />
        ) : !config ? (
          <SCard>
            <div className="flex p-4">
              <Spinner />
            </div>
          </SCard>
        ) : roles.length === 0 ? (
          <SCard>
            <div className="p-4" data-testid="roles-empty">
              <UIEmpty className="gap-4 rounded-xl border border-dashed px-6 py-10">
                <EmptyHeader className="gap-1.5">
                  <EmptyMedia variant="icon">
                    <Users />
                  </EmptyMedia>
                  <EmptyTitle className="text-base font-normal text-foreground/80">{t('No roles yet')}</EmptyTitle>
                  <EmptyDescription className="text-sm">
                    {t(
                      'Create a role with its own provider account, model, thinking level, safety level, and instructions, then mention it with @ in any conversation.',
                    )}
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canMutate || restoring}
                    onClick={() => setConfirmRestore(true)}
                    data-testid="empty-restore-default-roles-btn"
                  >
                    {restoring ? <Spinner className="size-(--icon-sm)" /> : <RotateCcw />}
                    {t('Restore defaults')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={!canMutate || restoring}
                    onClick={() => setDialog({ mode: 'new' })}
                    data-testid="empty-add-role-btn"
                  >
                    <Plus />
                    {t('Add role')}
                  </Button>
                </EmptyContent>
              </UIEmpty>
            </div>
          </SCard>
        ) : (
          <div className="flex flex-col gap-2.5" data-testid="roles-list">
            {roles.map((role) => {
              const summary = roleSummaryParts(role, providers, t, tf)
              const warnMode = !!summary.modeIdEffective && fullAccess(summary.modeIdEffective)
              return (
                <button
                  key={role.id}
                  type="button"
                  onClick={() => setDialog({ mode: 'edit', role })}
                  data-testid={`role-card-${role.name}`}
                  className="group flex w-full items-center gap-3.5 rounded-xl border bg-card px-4 py-3.5 text-left shadow-xs outline-none transition-colors hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span
                    className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted/75 text-xl"
                    aria-hidden
                  >
                    {role.icon ? <span>{role.icon}</span> : <Mark provider={role.provider} size={20} badge={false} />}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-base font-medium text-foreground">@{role.name}</span>
                      {role.shortcut && (
                        <span
                          data-testid={`role-shortcut-badge-${role.shortcut}`}
                          title={role.shortcut === 'review' ? t('Review changes (/review)') : '/btw'}
                          className="inline-flex h-5 items-center rounded-full bg-primary/10 px-2 font-mono text-2xs font-medium text-primary"
                        >
                          /{role.shortcut}
                        </span>
                      )}
                      {!summary.providerReady && <Badge tone="warning">{t('Unavailable')}</Badge>}
                    </div>
                    {role.description && (
                      <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{role.description}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground/85">
                        <Mark provider={role.provider} size={14} />
                        <span className="truncate">{summary.providerLabel}</span>
                      </span>
                      <span className="opacity-45">·</span>
                      <span className={cn('truncate', summary.modelUnknown && 'font-mono')} title={summary.modelTitle}>
                        {summary.modelLabel}
                      </span>
                      {summary.thinkingLabel && (
                        <>
                          <span className="opacity-45">·</span>
                          <span className="truncate" title={summary.thinkingTitle}>
                            {summary.thinkingLabel}
                          </span>
                        </>
                      )}
                      {summary.modeLabel && (
                        <>
                          <span className="opacity-45">·</span>
                          <span className={cn('truncate', warnMode && 'text-warning')} title={summary.modeTitle}>
                            {summary.modeLabel}
                          </span>
                        </>
                      )}
                    </div>
                    {summary.behaviorTags.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-testid="role-card-behaviors">
                        {summary.behaviorTags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-md bg-muted/65 px-1.5 py-0.5 text-2xs text-muted-foreground"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <ChevronRight className="size-(--icon-md) shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                </button>
              )
            })}
          </div>
        )}
      </div>

      {dialog && (
        <RoleEditorDialog
          key={`${hostCurrent ?? 'local'}:${dialog.mode === 'edit' ? dialog.role.id : 'new'}`}
          editingRole={dialog.mode === 'edit' ? dialog.role : null}
          roles={roles}
          onClose={() => setDialog(null)}
        />
      )}

      <AlertDialog open={confirmRestore} onOpenChange={setConfirmRestore}>
        <AlertDialogContent className="sm:max-w-[420px]" data-testid="restore-default-roles-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('Restore missing default roles?')}</AlertDialogTitle>
            <AlertDialogDescription className="text-sm">
              {t('Adds back any missing default roles without changing or removing your edited or custom roles.')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="[&_button]:rounded-lg">
            <AlertDialogCancel data-testid="restore-default-roles-cancel-btn">{t('Cancel')}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="restore-default-roles-confirm-btn"
              disabled={restoring}
              onClick={() => void restoreDefaults()}
            >
              {t('Restore defaults')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function SelectField({
  id,
  testId,
  label,
  icon,
  value,
  disabled,
  onChange,
  hint,
  hintTone,
  children,
}: {
  id: string
  testId?: string
  label: string
  icon?: ReactNode
  value: string
  disabled?: boolean
  onChange: (value: string) => void
  hint?: string
  hintTone?: 'muted' | 'warning' | 'danger'
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-foreground/90">
        {label}
      </label>
      <div className="relative flex items-center">
        {icon && (
          <span className="pointer-events-none absolute left-2.5 flex items-center text-muted-foreground">{icon}</span>
        )}
        <select
          id={id}
          data-testid={testId}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.currentTarget.value)}
          className={cn(
            'h-9 w-full min-w-0 truncate appearance-none rounded-lg border border-input bg-background pr-8 text-sm text-foreground shadow-xs outline-none transition-[color,box-shadow]',
            'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
            'disabled:cursor-not-allowed disabled:opacity-55',
            icon ? 'pl-8' : 'pl-3',
          )}
        >
          {children}
        </select>
        <ChevronDown className="pointer-events-none absolute right-2.5 size-(--icon-sm) text-muted-foreground" />
      </div>
      {hint && (
        <span
          className={cn(
            'text-2xs leading-snug',
            hintTone === 'danger'
              ? 'text-destructive'
              : hintTone === 'warning'
                ? 'text-warning'
                : 'text-muted-foreground',
          )}
        >
          {hint}
        </span>
      )}
    </div>
  )
}

function EmojiPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('Role icon')}
          title={t('Choose an emoji')}
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-lg border border-input bg-background text-lg shadow-xs outline-none transition-colors hover:bg-accent/60 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
            !value && 'text-muted-foreground',
          )}
        >
          {value ? <span>{value}</span> : <SmilePlus className="size-(--icon-md)" />}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-3">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('Choose an emoji')}</span>
            {value && (
              <button
                type="button"
                onClick={() => {
                  onChange('')
                  setOpen(false)
                }}
                className="rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {t('Remove icon')}
              </button>
            )}
          </div>
          <div className="grid grid-cols-8 gap-1">
            {ROLE_EMOJIS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => {
                  onChange(emoji)
                  setOpen(false)
                }}
                className={cn(
                  'flex size-7 items-center justify-center rounded-md text-base transition-colors hover:bg-accent',
                  value === emoji && 'bg-accent ring-1 ring-primary/50',
                )}
              >
                {emoji}
              </button>
            ))}
          </div>
          <Input
            value={value}
            maxLength={8}
            onChange={(e) => onChange(e.target.value)}
            placeholder={t('Custom emoji')}
            aria-label={t('Custom emoji')}
            className="h-8 text-sm"
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

function RoleEditorDialog({
  editingRole,
  roles,
  onClose,
}: {
  editingRole: AgentRole | null
  roles: AgentRole[]
  onClose: () => void
}) {
  const config = usePages((s) => s.config)
  const providers = useApp((s) => s.providers)
  const connStatus = useApp((s) => s.conn.status)
  const hostLabel = useCurrentHostLabel()
  const [draft, setDraft] = useState<RoleDraft>(() =>
    editingRole ? draftForExistingRole(editingRole) : draftForNewRole(providers),
  )
  const [touchedName, setTouchedName] = useState(false)
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const availableProviders = useMemo(() => providers.filter(providerAvailable), [providers])
  const selectedProvider = useMemo(() => providers.find((p) => p.id === draft.provider), [providers, draft.provider])
  const providerIsAvailable = !!selectedProvider && providerAvailable(selectedProvider)

  useEffect(() => {
    if (!editingRole && !draft.provider && availableProviders.length > 0) {
      setDraft((prev) => switchRoleProvider(prev, availableProviders[0].id, providers))
    }
  }, [editingRole, draft.provider, availableProviders, providers])

  const taken = useMemo(
    () => takenRoleNames(roles, providers, config, editingRole?.id),
    [roles, providers, config, editingRole?.id],
  )
  const nameError = roleNameProblem(draft.name, taken)
  const retainedProvider =
    !!editingRole && draft.provider === editingRole.provider && draft.modeId === (editingRole.modeId ?? '')

  const providerError = !draft.provider
    ? 'Choose a provider account'
    : !providerIsAvailable && !retainedProvider
      ? 'The role’s provider is unavailable'
      : null

  const selectableModels = useMemo(() => selectableModelsForRole(selectedProvider), [selectedProvider])
  const defaultModel = useMemo(() => providerDefaultModel(selectedProvider), [selectedProvider])
  const modelUnknown = !!draft.model && !selectableModels.some((m) => m.id === draft.model)
  const modelsSupported = selectableModels.length > 0 || modelUnknown

  const thinkingOpts = useMemo(
    () => roleThinkingOptions(selectedProvider, draft.model),
    [selectedProvider, draft.model],
  )
  const defThinkingId = useMemo(
    () => defaultRoleThinking(selectedProvider, draft.model),
    [selectedProvider, draft.model],
  )
  const defThinkingOpt = thinkingOpts.find((o) => o.id === defThinkingId)
  const thinkingUnknown = !!draft.thinkingOptionId && !thinkingOpts.some((o) => o.id === draft.thinkingOptionId)
  const thinkingSupported = thinkingOpts.length > 0 || thinkingUnknown
  const effectiveThinkingOpt = thinkingOpts.find((o) => o.id === (draft.thinkingOptionId || defThinkingId))

  const modes = selectedProvider?.modes ?? []
  const defModeId = defaultRoleMode(selectedProvider)
  const defModeOpt = modes.find((m) => m.id === defModeId)
  const modeUnknown = !!draft.modeId && !modes.some((m) => m.id === draft.modeId)
  const modesSupported = modes.length > 0 || modeUnknown
  const effectiveMode = modes.find((m) => m.id === (draft.modeId || defModeId))
  const modeError =
    selectedProvider && draft.modeId && !modes.some((m) => m.id === draft.modeId) && !retainedProvider
      ? 'Choose an available permission mode for this role'
      : null

  const reviewHolder = useMemo(() => roleWithShortcut(roles, 'review', editingRole?.id), [roles, editingRole?.id])
  const btwHolder = useMemo(() => roleWithShortcut(roles, 'btw', editingRole?.id), [roles, editingRole?.id])
  const reboundFrom = draft.shortcut === 'review' ? reviewHolder : draft.shortcut === 'btw' ? btwHolder : undefined

  const modeHint = roleModeHint({
    modeError,
    providerIsAvailable,
    modesSupported,
    effectiveMode,
    provider: selectedProvider,
    workspace: draft.workspace,
  })
  const workspaceHint = roleWorkspaceHint(draft.workspace)
  const contextHint = roleContextHint(draft.context)
  const notifyHint = roleNotifyParentHint(draft.notifyParent)
  const shortcutHint = reboundFrom ? undefined : roleShortcutHint(draft.shortcut)
  const activeShortcutLabel = draft.shortcut === 'review' ? t('Review changes (/review)') : '/btw'

  const ModeIcon = modeIconOf(effectiveMode?.id ?? draft.modeId)
  const warnMode = !!(effectiveMode?.id && fullAccess(effectiveMode.id))

  const canSave = !saving && config !== null && connStatus === 'open' && !nameError && !providerError && !modeError

  const save = async () => {
    setTouchedName(true)
    if (!canSave) return
    const latestConfig = usePages.getState().config
    if (!latestConfig) return
    const currentRoles = agentRolesOf(configAt(latestConfig, '/orchestration/roles'))
    const saved = roleFromDraft(draft, editingRole?.id)
    const next = upsertRole(currentRoles, saved)
    setSaving(true)
    const ok = await patchConfig(configPatch('/orchestration/roles', next), 'Could not save role')
    setSaving(false)
    if (ok) {
      notify(editingRole ? tf('Saved @{}', saved.name) : tf('Added @{}', saved.name))
      onClose()
    }
  }

  const remove = async () => {
    if (!editingRole || saving) return
    const latestConfig = usePages.getState().config
    if (!latestConfig) return
    const currentRoles = agentRolesOf(configAt(latestConfig, '/orchestration/roles'))
    const next = removeRole(currentRoles, editingRole.id)
    setSaving(true)
    const ok = await patchConfig(configPatch('/orchestration/roles', next), 'Could not delete role')
    setSaving(false)
    setConfirmDelete(false)
    if (ok) {
      notify(tf('Deleted @{}', editingRole.name))
      onClose()
    }
  }

  const previewHandle = draft.name.trim() || 'reviewer'

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && !confirmDelete && onClose()}>
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[88vh] w-[min(92vw,600px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
          data-testid="role-editor-dialog"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void save()
            }
          }}
        >
          <DialogHeader className="shrink-0 gap-1.5 border-b border-border/60 px-6 pt-5 pb-4 text-left">
            <div className="flex items-center justify-between gap-3">
              <DialogTitle>{editingRole ? t('Edit agent role') : t('Add agent role')}</DialogTitle>
              <DialogCloseButton className="-mr-1.5" />
            </div>
            <DialogDescription>
              {t('Uses your configured provider accounts. Does not store API keys or MCP selections.')}
            </DialogDescription>
          </DialogHeader>

          <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="role-name" className="text-sm font-medium text-foreground">
                {t('Role name')}
              </label>
              <div className="flex items-center gap-2">
                <EmojiPicker value={draft.icon} onChange={(icon) => setDraft((prev) => ({ ...prev, icon }))} />
                <Input
                  id="role-name"
                  autoFocus
                  value={draft.name}
                  aria-invalid={(touchedName || draft.name.length > 0) && !!nameError}
                  onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                  onBlur={() => setTouchedName(true)}
                  placeholder={t('e.g. reviewer, frontend-dev')}
                  className="h-9 flex-1"
                />
              </div>
              {(touchedName || draft.name.length > 0) && nameError && (
                <p className="text-xs text-destructive" role="alert">
                  {t(nameError)}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-3 rounded-xl border border-border/75 bg-muted/45 p-3.5 dark:bg-muted/25">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <Laptop className="size-(--icon-sm) shrink-0" />
                  <span>{t('Runs on')}</span>
                  <span className="truncate font-medium text-foreground">{hostLabel}</span>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span
                    className={cn(
                      'inline-flex max-w-[220px] items-center gap-1 truncate rounded-full border bg-background px-2.5 py-0.5 font-mono text-xs',
                      draft.name.trim() ? 'font-medium text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {draft.icon && <span aria-hidden>{draft.icon}</span>}
                    <span className="truncate">@{previewHandle}</span>
                  </span>
                  {draft.shortcut && (
                    <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 font-mono text-xs font-medium text-primary">
                      /{draft.shortcut}
                    </span>
                  )}
                </div>
              </div>

              {draft.provider && !providerIsAvailable && (
                <div className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
                  <TriangleAlert className="mt-0.5 size-(--icon-sm) shrink-0" />
                  <span>
                    {t('This provider account is currently unavailable. Choose another account to use this role.')}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField
                  id="role-provider"
                  label={t('Provider account')}
                  icon={draft.provider ? <Mark provider={draft.provider} size={15} badge={false} /> : undefined}
                  value={draft.provider}
                  disabled={availableProviders.length === 0 && !draft.provider}
                  onChange={(nextId) => setDraft((prev) => switchRoleProvider(prev, nextId, providers))}
                  hint={
                    availableProviders.length === 0 && !draft.provider
                      ? t('No ready providers available')
                      : providerError
                        ? t(providerError)
                        : undefined
                  }
                  hintTone={providerError ? 'danger' : 'muted'}
                >
                  {availableProviders.length === 0 && !draft.provider && (
                    <option value="">{t('No ready providers available')}</option>
                  )}
                  {draft.provider && !providerIsAvailable && (
                    <option value={draft.provider}>
                      {`${selectedProvider?.label ?? draft.provider} (${t('Unavailable')})`}
                    </option>
                  )}
                  {availableProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </SelectField>

                <SelectField
                  id="role-model"
                  label={t('Model')}
                  icon={<Cpu className="size-(--icon-sm)" />}
                  value={!providerIsAvailable ? draft.model : modelsSupported ? draft.model : ''}
                  disabled={!providerIsAvailable || !modelsSupported}
                  onChange={(nextModel) => setDraft((prev) => switchRoleModel(prev, nextModel, selectedProvider))}
                  hint={
                    providerIsAvailable && !modelsSupported
                      ? t('This provider does not expose selectable models.')
                      : undefined
                  }
                >
                  {!providerIsAvailable ? (
                    <option value={draft.model}>{draft.model || t('Provider default')}</option>
                  ) : !modelsSupported ? (
                    <option value="">{t('Not supported')}</option>
                  ) : (
                    <>
                      <option value="">
                        {defaultModel ? tf('Default ({})', defaultModel.label) : t('Provider default')}
                      </option>
                      {modelUnknown && <option value={draft.model}>{draft.model}</option>}
                      {selectableModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </>
                  )}
                </SelectField>

                <SelectField
                  id="role-mode"
                  label={t('Safety level (Permission mode)')}
                  icon={<ModeIcon className={cn('size-(--icon-sm)', warnMode && 'text-warning')} />}
                  value={!providerIsAvailable ? draft.modeId : modesSupported ? draft.modeId : ''}
                  disabled={!providerIsAvailable || !modesSupported}
                  onChange={(modeId) => setDraft((prev) => ({ ...prev, modeId }))}
                  hint={modeHint ? t(modeHint) : undefined}
                  hintTone={modeError ? 'danger' : warnMode ? 'warning' : 'muted'}
                >
                  {!providerIsAvailable ? (
                    <option value={draft.modeId}>
                      {effectiveMode ? t(effectiveMode.label) : draft.modeId || t('Provider default')}
                    </option>
                  ) : !modesSupported ? (
                    <option value="">{t('Not supported')}</option>
                  ) : (
                    <>
                      <option value="">
                        {defModeOpt ? tf('Default ({})', t(defModeOpt.label)) : t('Provider default')}
                      </option>
                      {modeUnknown && <option value={draft.modeId}>{draft.modeId}</option>}
                      {modes.map((m) => (
                        <option key={m.id} value={m.id}>
                          {t(m.label)}
                        </option>
                      ))}
                    </>
                  )}
                </SelectField>

                <SelectField
                  id="role-thinking"
                  label={t('Thinking level')}
                  icon={<Brain className="size-(--icon-sm)" />}
                  value={
                    !providerIsAvailable ? draft.thinkingOptionId : thinkingSupported ? draft.thinkingOptionId : ''
                  }
                  disabled={!providerIsAvailable || !thinkingSupported}
                  onChange={(thinkingOptionId) => setDraft((prev) => ({ ...prev, thinkingOptionId }))}
                  hint={
                    !providerIsAvailable
                      ? undefined
                      : !thinkingSupported
                        ? t('This model does not support thinking levels.')
                        : effectiveThinkingOpt?.description
                          ? t(effectiveThinkingOpt.description)
                          : undefined
                  }
                >
                  {!providerIsAvailable ? (
                    <option value={draft.thinkingOptionId}>
                      {draft.thinkingOptionId ? t(draft.thinkingOptionId) : t('Model default')}
                    </option>
                  ) : !thinkingSupported ? (
                    <option value="">{t('Not supported')}</option>
                  ) : (
                    <>
                      <option value="">
                        {defThinkingOpt ? tf('Default ({})', t(defThinkingOpt.label)) : t('Model default')}
                      </option>
                      {thinkingUnknown && <option value={draft.thinkingOptionId}>{t(draft.thinkingOptionId)}</option>}
                      {thinkingOpts.map((o) => (
                        <option key={o.id} value={o.id}>
                          {t(o.label)}
                        </option>
                      ))}
                    </>
                  )}
                </SelectField>
              </div>
            </div>

            <div
              className="flex flex-col gap-3 rounded-xl border border-border/75 bg-muted/45 p-3.5 dark:bg-muted/25"
              data-testid="role-execution-section"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <span className="text-xs font-medium text-foreground">{t('Execution & shortcuts')}</span>
                <span className="text-2xs text-muted-foreground">
                  {t('Unset options use the delegation defaults.')}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <SelectField
                  id="role-workspace"
                  testId="role-workspace-select"
                  label={t('Workspace mode')}
                  icon={<FolderGit2 className="size-(--icon-sm)" />}
                  value={draft.workspace}
                  disabled={saving}
                  onChange={(value) => setDraft((prev) => ({ ...prev, workspace: value as '' | AgentRoleWorkspace }))}
                  hint={workspaceHint ? t(workspaceHint) : undefined}
                >
                  <option value="">{t('Use delegation setting')}</option>
                  <option value="shared">{t('Shared directory')}</option>
                  <option value="isolated">{t('Isolated workspace')}</option>
                </SelectField>

                <SelectField
                  id="role-context"
                  testId="role-context-select"
                  label={t('Context')}
                  icon={<FileText className="size-(--icon-sm)" />}
                  value={draft.context}
                  disabled={saving}
                  onChange={(value) => setDraft((prev) => ({ ...prev, context: value as '' | AgentRoleContext }))}
                  hint={contextHint ? t(contextHint) : undefined}
                >
                  <option value="">{t('Use delegation setting')}</option>
                  <option value="clean">{t('No context')}</option>
                  <option value="brief">{t('Conversation brief')}</option>
                  <option value="diff">{t('Current Git diff')}</option>
                  <option value="fork">{t('Inherit session')}</option>
                </SelectField>

                <SelectField
                  id="role-notify-parent"
                  testId="role-notify-parent-select"
                  label={t('Auto-notify parent')}
                  icon={<Bell className="size-(--icon-sm)" />}
                  value={draft.notifyParent}
                  disabled={saving}
                  onChange={(value) => setDraft((prev) => ({ ...prev, notifyParent: value as RoleNotifyDraft }))}
                  hint={notifyHint ? t(notifyHint) : undefined}
                >
                  <option value="">{t('Use delegation setting')}</option>
                  <option value="true">{t('Notify when done')}</option>
                  <option value="false">{t('Don’t notify')}</option>
                </SelectField>

                <SelectField
                  id="role-shortcut"
                  testId="role-shortcut-select"
                  label={t('Shortcut')}
                  icon={<Slash className="size-(--icon-sm)" />}
                  value={draft.shortcut}
                  disabled={saving}
                  onChange={(value) => setDraft((prev) => ({ ...prev, shortcut: value as '' | AgentRoleShortcut }))}
                  hint={shortcutHint ? t(shortcutHint) : undefined}
                >
                  <option value="">{t('Not bound')}</option>
                  <option value="review">
                    {reviewHolder
                      ? tf('Review changes (/review, bound to @{})', reviewHolder.name)
                      : t('Review changes (/review)')}
                  </option>
                  <option value="btw">{btwHolder ? tf('/btw (bound to @{})', btwHolder.name) : '/btw'}</option>
                </SelectField>
              </div>

              {reboundFrom && draft.shortcut && (
                <div
                  data-testid="role-shortcut-transfer-hint"
                  className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
                >
                  <ArrowRightLeft className="mt-0.5 size-(--icon-sm) shrink-0" />
                  <span>{tf('Saving will move {} from @{} to this role.', activeShortcutLabel, reboundFrom.name)}</span>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="role-description" className="text-sm font-medium text-foreground">
                  {t('Description')}
                </label>
                <span className="text-xs text-muted-foreground">{t('Optional')}</span>
              </div>
              <Input
                id="role-description"
                value={draft.description}
                onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
                placeholder={t('Shown in @ suggestions and role cards')}
                className="h-9"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="role-instructions" className="text-sm font-medium text-foreground">
                  {t('Default instructions')}
                </label>
                <span className="text-xs text-muted-foreground">{t('Optional')}</span>
              </div>
              <Textarea
                id="role-instructions"
                value={draft.instructions}
                onChange={(e) => setDraft((prev) => ({ ...prev, instructions: e.target.value }))}
                placeholder={t('Extra instructions prepended whenever this role runs…')}
                className="min-h-[96px] max-h-[220px] resize-y"
              />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 border-t border-border/60 bg-muted/25 px-6 py-3.5">
            {editingRole && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
                className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                data-testid="role-delete-btn"
              >
                <Trash2 />
                {t('Delete')}
              </Button>
            )}
            <div className="ml-auto flex items-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={saving}>
                {t('Cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canSave}
                onClick={() => void save()}
                data-testid="role-save-btn"
              >
                {saving && <Spinner className="size-(--icon-sm)" />}
                {t('Save')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={tf('Delete “@{}”?', editingRole?.name ?? '')}
        description={tf(
          'Existing conversations keep running. You will no longer be able to mention @{} in new messages.',
          editingRole?.name ?? '',
        )}
        confirm={t('Delete')}
        cancel={t('Cancel')}
        destructive
        onConfirm={() => void remove()}
      />
    </>
  )
}
