// Settings › Agents & models (after T3 Code's providers settings): one row
// per provider with its status and sign-in at a glance and the switch that
// turns it on; a row opens to its details (how it signs in, its name and
// colour, where its CLI and files are, its models: favourites, order, shown
// in the picker or not; updating, installing or removing it); adding a
// provider (another account, signed in on its own, or an API endpoint) in
// steps. Then the model new conversations start on, and the one that names
// chats and branches.

import {
  ArrowDown,
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Info,
  ListTodo,
  Lock,
  PenLine,
  Plus,
  RotateCw,
  Shield,
  ShieldCheck,
  ShieldOff,
  Star,
  Terminal,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, tf } from '@/i18n'
import { elapsed } from '@aries/core/installs'
import { type Provider, type ProviderPlan, providerAvailable } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { notify, useApp } from '@/store/app'
import { type DefaultPermission, updateSettings, useSettings } from '@/store/settings'
import { Spinner, Switch } from '@/components/blocks'
import { Actions, Sheet } from './dialogs'
import { type Diagnostic, methodLabel } from './records'
import {
  type Base,
  BASE_LABEL,
  type AgyAuth,
  AGY_AUTHS,
  AGENT_ACCENTS,
  absoluteDir,
  accentOf,
  accentPatch,
  accountIdAndDir,
  accountPatch,
  agyBrowser,
  agyPatch,
  agyProblem,
  allowAutoRouteOf,
  allowAutoRoutePatch,
  createdByAries,
  defaultModelOf,
  defaultModelPatch,
  enabledOf,
  enablePatch,
  familyOf,
  forbiddenModel,
  groupProviderModels,
  homeFromConfigDir,
  installable,
  type KeyInstance,
  dshEndpointOf,
  dshEndpointPatch,
  dshEndpointProblem,
  DSH_BASE_URL,
  keyInstancePatch,
  keyInstanceProblem,
  labelPatch,
  loginCommand,
  nativeClaude,
  newer,
  newId,
  offeredModels,
  orchestrationNoteOf,
  orchestrationNotePatch,
  parseModels,
  PRESETS,
  presetWithModels,
  removePatch,
  sameFolder,
  shellQuote,
  sortProviderModels,
  throughGateway,
  toggleModel,
  versionOf,
  fullVersionOf,
} from './agentsLib'
import { SCard, Select, SResetButton, SRow, Seg } from './settingsKit'
import { localModels, useLocal } from '../composer/controls'
import {
  type AgentUpdate,
  cancelSignIn,
  clearSignIn,
  cancelInstall,
  installAgent,
  isThisMac,
  loadAgentUpdate,
  loadDiagnostic,
  patchConfig,
  refreshProviderModels,
  refreshProviders,
  sendSignInReply,
  signIn,
  signOut,
  updateAgent,
  usePages,
} from './store'
import { ProviderMark } from '../ProviderMark'

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Where a provider stands

type Standing =
  | 'off'
  | 'checking'
  | 'ready'
  | 'authenticated'
  | 'unchecked'
  | 'uncheckedCreds'
  | 'unauthenticated'
  | 'signedOut'
  | 'missing'

function standingOf(p: Provider, d: Diagnostic | undefined, on: boolean): Standing {
  if (!on) return 'off'
  if (p.status === 'loading') return 'checking'
  if (!providerAvailable(p)) return 'missing'
  const l = d?.login
  if (!l) return 'ready'
  if (l.status === 'authenticated') return 'authenticated'
  if (l.status === 'unknown')
    return l.method === 'gemini-api-key' || l.method === 'agent-platform' ? 'uncheckedCreds' : 'unchecked'
  if (l.status === 'unauthenticated') return 'unauthenticated'
  if (!l.signedIn) return 'signedOut'
  return 'ready'
}

const STANDING_LABEL: Record<Standing, string> = {
  off: 'Disabled',
  checking: 'Checking…',
  ready: 'Ready',
  authenticated: 'Authenticated',
  unchecked: 'Installed · Sign-in not checked',
  uncheckedCreds: 'Configured · Not verified yet',
  unauthenticated: 'Not authenticated',
  signedOut: 'Not signed in',
  missing: 'Unavailable',
}

const STANDING_DOT: Record<Standing, string> = {
  off: 'bg-muted-foreground/45',
  checking: 'bg-muted-foreground/45',
  unchecked: 'bg-muted-foreground',
  uncheckedCreds: 'bg-muted-foreground',
  ready: 'bg-success',
  authenticated: 'bg-success',
  signedOut: 'bg-warning',
  unauthenticated: 'bg-warning',
  missing: 'bg-destructive',
}

const methodName = (m: string | undefined): string | undefined => {
  const label = methodLabel(m)
  return label ? t(label) : undefined
}

/** `ChatGPT account · me@x.com · ChatGPT Plus`. */
const loginSummary = (l: NonNullable<Diagnostic['login']>): string =>
  [methodName(l.method) ?? t('Signed in'), l.email, l.plan].filter(Boolean).join(' · ')

/** The host's home folder: from Claude Code's config folder, else this Mac's. */
function useAgentHome(): string | null {
  const diagnostics = usePages((s) => s.diagnostics)
  const [mine, setMine] = useState<string | null>(null)
  useEffect(() => {
    if (isThisMac()) void window.aries.settings?.home().then(setMine)
  }, [])
  for (const d of Object.values(diagnostics)) {
    if (d === 'loading') continue
    const home = d.login?.configDir ? homeFromConfigDir(d.login.configDir) : null
    if (home) return home
  }
  return mine
}

// ---------------------------------------------------------------------------
// The card of agents

export function AgentsSection() {
  const providers = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const diagnostics = usePages((s) => s.diagnostics)
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const ids = useMemo(() => providers.map((p) => p.id).join(','), [providers])
  useEffect(() => {
    for (const id of ids.split(',').filter(Boolean)) if (!usePages.getState().diagnostics[id]) void loadDiagnostic(id)
  }, [ids])
  return (
    <SCard>
      {providers.length === 0 && (
        <div className="flex h-[120px] items-center justify-center">
          <Spinner />
        </div>
      )}
      {providers.map((p) => {
        const d = diagnostics[p.id]
        return (
          <AgentRow
            key={p.id}
            provider={p}
            diagnostic={d === 'loading' ? undefined : d}
            config={config}
            open={open === p.id}
            onToggle={() => setOpen(open === p.id ? null : p.id)}
          />
        )
      })}
      <div className="flex items-center gap-2 border-t py-2 pr-3 pl-1.5">
        <Button variant="ghost" onClick={() => setAdding(true)}>
          <Plus />
          {t('Add provider')}
        </Button>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t('Check again')}
          title={t('Check again')}
          onClick={() => refreshProviders(providers.map((p) => p.id))}
        >
          <RotateCw />
        </Button>
      </div>
      {adding && <AddProviderDialog onClose={() => setAdding(false)} />}
    </SCard>
  )
}

function AgentRow({
  provider: p,
  diagnostic: d,
  config,
  open,
  onToggle,
}: {
  provider: Provider
  diagnostic?: Diagnostic
  config: Json | null
  open: boolean
  onToggle: () => void
}) {
  const local = useLocal((st) => st.models)
  const family = familyOf(config, p.id)
  const on = enabledOf(config, p)
  const gateway = throughGateway(p, family)
  const native = nativeClaude(p.id, config)
  const standing = standingOf(p, d, on)
  // Its CLI is being installed: not there yet, and nothing wrong.
  const installing = usePages((s) => standing === 'missing' && !!s.agentInstalls[p.id]?.running)
  const installed = d?.version ? versionOf(d.version) : null
  const update = usePages((s) => (d?.path ? s.agentUpdates[d.path] : undefined))
  useEffect(() => {
    if (d?.path) void loadAgentUpdate(d.path)
  }, [d?.path])
  const weighed = d?.version ? fullVersionOf(d.version) : null
  const latest = update?.latest && weighed && newer(weighed, update.latest) ? update.latest : null
  const accent = accentOf(config, p.id)
  const manualOnly = !allowAutoRouteOf(config, p.id)
  const models = offeredModels(p, localModels(p.id, local)).length

  const summary: string[] = []
  if (standing === 'missing')
    summary.push(p.error ?? d?.error ?? t("Not installed, or not found on the service's PATH"))
  else if (standing === 'unchecked' || standing === 'uncheckedCreds' || standing === 'unauthenticated') {
    const m = methodName(d?.login?.method)
    if (m) summary.push(m)
    if (models > 0) summary.push(tf('{} models', models))
  } else {
    if (d?.login?.signedIn) summary.push(loginSummary(d.login))
    if (models > 0) summary.push(tf('{} models', models))
  }

  return (
    <div className={cn('[&+&]:border-t', open ? 'bg-muted/40' : 'bg-card')}>
      {/* The whole row is the target, edge to edge: the button's ::before covers it, the switch and the update arrow sit above. */}
      <div className="relative flex items-center gap-3 p-4 transition-colors hover:bg-accent/40 has-[>button:focus-visible]:bg-accent/40">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-start gap-3 text-left outline-none before:absolute before:inset-0 before:content-['']"
        >
          <span className="relative flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted">
            <ProviderMark family={family} />
            {accent && (
              <span
                className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card"
                style={{ background: accent }}
              />
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-medium">{p.label}</span>
              {installed && <span className="font-mono text-[12px] text-muted-foreground">{weighed ?? installed}</span>}
              {update?.updating && (
                <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
                  <Spinner className="size-3.5" />
                  {t('Updating…')}
                </span>
              )}
              {latest && d?.path && !update?.updating && (
                <span
                  role="button"
                  tabIndex={0}
                  aria-label={tf('Update to {}', latest)}
                  title={tf('Update to {}', latest)}
                  className="relative rounded-full p-0.5 text-primary hover:bg-accent"
                  onClick={(e) => {
                    e.stopPropagation()
                    void updateAgent(d.path!, [p.id])
                  }}
                >
                  <ArrowUp className="size-3.5" />
                </span>
              )}
              {gateway && (
                <span
                  className={cn(
                    'rounded-full border px-2 text-[11px] leading-5',
                    native ? 'border-warning/50 text-warning' : 'text-muted-foreground',
                  )}
                >
                  {t('Through a gateway')}
                </span>
              )}
              {manualOnly && (
                <span className="rounded-full border px-2 text-[11px] leading-5 text-muted-foreground">
                  {t('Manual only')}
                </span>
              )}
            </span>
            <span className="flex items-center gap-1.5">
              <span
                className={cn(
                  'size-[7px] shrink-0 rounded-full',
                  installing ? 'animate-pulse bg-muted-foreground' : STANDING_DOT[standing],
                )}
              />
              <span
                className={cn(
                  'line-clamp-2 min-w-0 flex-1 text-[12px]',
                  standing === 'missing' && !installing ? 'text-destructive' : 'text-muted-foreground',
                )}
              >
                {installing ? t('Installing…') : [t(STANDING_LABEL[standing]), ...summary].join(' · ')}
              </span>
            </span>
          </span>
        </button>
        <Switch
          className="relative"
          checked={on}
          onCheckedChange={(next) => void patchConfig(enablePatch(p.id, next), t('Could not save the setting'))}
          aria-label={tf('{} on', p.label)}
        />
      </div>
      {open && (
        // Below the row's own padding, not inside it: its first line clears the row's hover.
        <div className="px-4 pt-2 pb-4">
          <Details
            provider={p}
            diagnostic={d}
            config={config}
            family={family}
            gateway={gateway}
            latest={latest}
            update={update}
          />
        </div>
      )}
    </div>
  )
}

/** A label and its value; `center` for a value that is a control (a button), not text. */
function Field({ label, children, center }: { label: string; children: ReactNode; center?: boolean }) {
  return (
    <div className={cn('flex gap-3', center ? 'items-center' : 'items-start')}>
      <span className={cn('w-[120px] shrink-0 text-[12px] text-muted-foreground', !center && 'pt-0.5')}>{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

const Muted = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn('text-[12px] text-muted-foreground', className)}>{children}</span>
)
const Mono = ({ children }: { children: ReactNode }) => (
  <span className="selectable font-mono text-[12px] break-all">{children}</span>
)

function WarningLine({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-1.5 text-warning">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
      <span className="flex-1 text-[12px]">{children}</span>
    </div>
  )
}

function Details({
  provider: p,
  diagnostic: d,
  config,
  family,
  gateway,
  latest,
  update,
}: {
  provider: Provider
  diagnostic?: Diagnostic
  config: Json | null
  family: string
  gateway: boolean
  latest: string | null
  update?: AgentUpdate
}) {
  const local = useLocal((st) => st.models)
  const codexCatalog = useLocal((st) => st.codexCatalog)
  const removable = createdByAries(config, p.id)
  const on = enabledOf(config, p)
  const [removing, setRemoving] = useState(false)
  const [runtimeOpen, setRuntimeOpen] = useState(false)
  const settings = useSettings()
  const way = signInWay(p, d, config, family)
  // Signed in with an account (not a key) by the CLI's own sign-in: its own sign-out.
  const canLogout =
    !!d?.login?.signedIn &&
    ((family === 'antigravity' && !!d.login.method?.startsWith('oauth')) ||
      (family === 'grok' && d.login.method === 'grok.com'))
  const hasFavorites = settings.favoriteModels.some((k) => k.startsWith(`${p.id}:`))
  const hasModels = offeredModels(p, localModels(p.id, local)).length > 0
  const hasRuntime = !!(d?.path || d?.files)
  const installableHere = on && p.status === 'unavailable' && installable(family)
  return (
    <div className="flex flex-col gap-3 pl-10">
      {gateway && nativeClaude(p.id, config) && (
        <WarningLine>
          {t(
            'Some of its models come through a gateway. Claude Code must run natively, on your own account: use its own models',
          )}
        </WarningLine>
      )}
      {(() => {
        // This Codex CLI older than the Codex that fetched its model list.
        const installed = p.id === 'codex' && isThisMac() && d?.version ? versionOf(d.version) : null
        const catalog = codexCatalog ? versionOf(codexCatalog) : null
        return installed && catalog && newer(installed, catalog) ? (
          <WarningLine>
            {tf(
              'This Codex CLI ({}) is older than the Codex its model list came from ({}): the newest models may be refused until it is updated',
              installed,
              catalog,
            )}
          </WarningLine>
        ) : null
      })()}
      {family === 'dsh' && (
        <Field label={t('API key')}>
          <DshKeyForm id={p.id} config={config} signedIn={p.signedIn === true} />
        </Field>
      )}
      <Field label={t('Account')} center={!!way}>
        {way ? (
          <SignInBlock id={p.id} way={way} />
        ) : (
          // As tall as the sign-out button, so the line sits level with its label with or without it.
          <div className="flex min-h-[22px] flex-wrap items-center gap-2">
            <LoginLine diagnostic={d} />
            {canLogout && (
              <button
                type="button"
                className="h-[22px] rounded-md px-2 text-[12px] font-medium text-muted-foreground hover:bg-accent"
                onClick={() => void signOut(p.id)}
              >
                {t('Sign out')}
              </button>
            )}
          </div>
        )}
      </Field>
      {removable && (
        <Field label={t('Display name')}>
          <NameField id={p.id} label={p.label} />
        </Field>
      )}
      <Field label={t('Color')}>
        <AccentSwatches id={p.id} current={accentOf(config, p.id)} />
      </Field>
      <div className="mt-1 flex flex-col gap-3 border-t pt-3">
        <div className="text-[12px] font-medium">{t('Model & routing')}</div>
        {hasModels && (
          <Field label={t('Preferred model')} center>
            <ProviderDefaultModelField provider={p} config={config} />
          </Field>
        )}
        <Field label={t('Auto-routing')}>
          <ProviderRoutingField id={p.id} config={config} />
        </Field>
      </div>
      {(providerAvailable(p) || hasModels || hasFavorites) && <ModelsSection provider={p} family={family} />}
      {hasRuntime && (
        <div className="mt-1 border-t pt-2">
          <button
            type="button"
            aria-expanded={runtimeOpen}
            onClick={() => setRuntimeOpen((o) => !o)}
            className="flex h-7 items-center gap-1.5 rounded-md px-1 text-[12px] font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRight
              className={cn('size-3.5 shrink-0 transition-transform duration-150', runtimeOpen && 'rotate-90')}
            />
            <span>{t('Runtime')}</span>
          </button>
          {runtimeOpen && (
            <div className="mt-2 flex flex-col gap-2.5 pl-5">
              {d?.path && (
                <Field label={t('Executable')}>
                  <Mono>{d.path}</Mono>
                </Field>
              )}
              {d?.files && (
                <Field label={t('Config folder')}>
                  <Mono>{d.files}</Mono>
                </Field>
              )}
            </div>
          )}
        </div>
      )}
      {installableHere && <InstallNews id={p.id} />}
      {update?.error && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-destructive">{tf('Update failed: {}', update.error)}</span>
          {update.command && <Muted className="font-mono">{tf('Run it yourself: {}', update.command)}</Muted>}
        </div>
      )}
      {(installableHere ||
        (d?.path && (latest || (update?.install && update.command === 'agy update'))) ||
        removable) && (
        <div className="flex flex-wrap items-center gap-2">
          {installableHere && <InstallButtons id={p.id} />}
          {/* It stays where it was pressed while the update runs: minutes, for some installers. */}
          {latest && d?.path && (
            <Button
              size="sm"
              variant="outline"
              disabled={update?.updating}
              onClick={() => void updateAgent(d.path!, [p.id])}
            >
              {update?.updating ? <Spinner className="size-3.5" /> : <Download />}
              {update?.updating ? tf('Updating to {}…', latest) : tf('Update to {}', latest)}
            </Button>
          )}
          {!latest && update?.install && update.command === 'agy update' && d?.path && (
            <Button
              size="sm"
              variant="outline"
              disabled={update?.updating}
              onClick={() => void updateAgent(d.path!, [p.id])}
            >
              {update?.updating ? <Spinner className="size-3.5" /> : <Download />}
              {update?.updating ? t('Updating…') : t('Update CLI')}
            </Button>
          )}

          {removable && (
            <Button size="sm" variant="ghost" onClick={() => setRemoving(true)}>
              <Trash2 />
              {t('Remove')}
            </Button>
          )}
        </div>
      )}
      {removing && <RemoveAgentDialog id={p.id} label={p.label} onClose={() => setRemoving(false)} />}
    </div>
  )
}

/** `Claude account · me@x.com · Max 20x · until 2026-11-29`, or that it is signed out. */
/** Installing a provider's CLI: the button, and while it runs the way to stop it. */
function InstallButtons({ id }: { id: string }) {
  const install = usePages((s) => s.agentInstalls[id])
  return (
    <>
      <Button size="sm" onClick={() => void installAgent(id)} disabled={install?.running}>
        {install?.running ? <Spinner className="size-3.5" /> : <Download />}
        {install?.running ? t('Installing…') : install?.error ? t('Try again') : t('Install')}
      </Button>
      {install?.running && (
        <Button size="sm" variant="ghost" onClick={() => cancelInstall(id)}>
          {t('Stop')}
        </Button>
      )}
    </>
  )
}

/** How an install goes: how long it has run and what the installer last wrote; when it failed, why, and its last lines to open. */
function InstallNews({ id }: { id: string }) {
  const install = usePages((s) => s.agentInstalls[id])
  const [, tick] = useState(0)
  const [logOpen, setLogOpen] = useState(false)
  const running = !!install?.running
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!install) return null
  if (install.running)
    return (
      <div className="flex min-w-0 items-baseline gap-2 text-[12px] text-muted-foreground" aria-live="polite">
        <span className="shrink-0 tabular-nums">{elapsed(Date.now() - (install.startedAt ?? Date.now()))}</span>
        <span className="min-w-0 truncate font-mono text-[11px]">{install.line ?? t('Installing…')}</span>
      </div>
    )
  if (!install.error) return null
  const log = install.log ?? []
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-[12px] text-destructive">{tf('Could not install it: {}', install.error)}</span>
      {log.length > 1 && (
        <>
          <button
            type="button"
            aria-expanded={logOpen}
            onClick={() => setLogOpen((o) => !o)}
            className="flex h-6 items-center gap-1 self-start rounded-md text-[12px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRight
              className={cn('size-3.5 shrink-0 transition-transform duration-150', logOpen && 'rotate-90')}
            />
            {t('Installer output')}
          </button>
          {logOpen && (
            <pre className="max-h-48 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground select-text">
              {log.join('\n')}
            </pre>
          )}
        </>
      )}
    </div>
  )
}

function LoginLine({ diagnostic: d }: { diagnostic?: Diagnostic }) {
  const l = d?.login
  if (!l) return <Muted>{d ? t('Not reported') : t('Checking…')}</Muted>
  if (!l.signedIn) {
    const m = methodName(l.method)
    const label =
      l.status === 'unauthenticated'
        ? m
          ? `${t('Not authenticated')} · ${m}`
          : t('Not authenticated')
        : t('Not signed in')
    return <span className="text-[12px] text-warning">{label}</span>
  }
  const parts = [
    methodName(l.method) ?? t('Signed in'),
    l.email,
    l.plan,
    l.expires ? tf('until {}', l.expires) : undefined,
  ].filter(Boolean)
  return <Muted>{parts.join(' · ')}</Muted>
}

/** An instance's name, saved when it is submitted. */
function NameField({ id, label }: { id: string; label: string }) {
  const [typed, setTyped] = useState(label)
  const changed = typed.trim() && typed.trim() !== label
  const save = () => {
    if (typed.trim()) void patchConfig(labelPatch(id, typed))
  }
  return (
    <div className="flex items-center gap-2">
      <Input
        className="h-8 flex-1"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && save()}
      />
      {changed && (
        <Button size="sm" variant="secondary" onClick={save}>
          {t('Save')}
        </Button>
      )}
    </div>
  )
}

/** Per-provider default model and optional reasoning level. */
function ProviderDefaultModelField({ provider: p, config }: { provider: Provider; config: Json | null }) {
  const local = useLocal((st) => st.models)
  const s = useSettings()
  const list = sortProviderModels(
    offeredModels(p, localModels(p.id, local)),
    (m) => m.id,
    (id) => s.favoriteModels.includes(`${p.id}:${id}`),
    s.modelOrder[p.id] ?? [],
    true,
  )
  const current = defaultModelOf(config, p.id)
  const chosen = current.model ? list.find((m) => m.id === current.model) : undefined
  const modelLabel = !current.model ? t('CLI default') : (chosen?.name ?? current.model)
  const levelNow =
    chosen &&
    (current.thinking && chosen.levels.some(([id]) => id === current.thinking) ? current.thinking : chosen.defaultLevel)
  const levelLabel = chosen?.levels.find(([id]) => id === levelNow)?.[1] ?? ''
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        icon={<Cpu />}
        label={modelLabel}
        ariaLabel={tf('{} preferred model', p.label)}
        groups={[
          {
            items: [
              {
                id: 'cli-default',
                label: t('CLI default'),
                hint: t("Use this provider's own default model"),
                checked: !current.model,
                onSelect: () => void patchConfig(defaultModelPatch(p.id, null, null), t('Could not save the setting')),
              },
            ],
          },
          {
            items: list.map((m) => ({
              id: m.id,
              label: m.name,
              checked: current.model === m.id,
              onSelect: () =>
                void patchConfig(
                  defaultModelPatch(p.id, m.id, m.defaultLevel ?? null),
                  t('Could not save the setting'),
                ),
            })),
          },
        ]}
      />
      {chosen && chosen.levels.length > 0 && (
        <Select
          icon={<Brain />}
          label={levelLabel || t('Default')}
          ariaLabel={tf('{} preferred reasoning', p.label)}
          groups={[
            {
              items: chosen.levels.map(([id, l]) => ({
                id,
                label: l,
                checked: id === levelNow,
                onSelect: () =>
                  void patchConfig(defaultModelPatch(p.id, chosen.id, id), t('Could not save the setting')),
              })),
            },
          ]}
        />
      )}
    </div>
  )
}

/** Whether lead agents may auto-route tasks to this provider, plus an optional 1-line specialty note. */
function ProviderRoutingField({ id, config }: { id: string; config: Json | null }) {
  const allowed = allowAutoRouteOf(config, id)
  const savedNote = orchestrationNoteOf(config, id)
  const [note, setNote] = useState(savedNote)
  useEffect(() => setNote(savedNote), [savedNote])
  const changed = note.trim() !== savedNote
  const saveNote = () => {
    void patchConfig(orchestrationNotePatch(id, note), t('Could not save the setting'))
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5">
        <Switch
          checked={allowed}
          onCheckedChange={(next) => void patchConfig(allowAutoRoutePatch(id, next), t('Could not save the setting'))}
          aria-label={t('Allow automatic routing')}
        />
        <Muted>
          {allowed
            ? t('Lead agents may discover and delegate tasks here automatically')
            : t('Manual selection only: excluded from automatic routing')}
        </Muted>
      </div>
      <div className="flex items-center gap-2">
        <Input
          className="h-8 flex-1 text-[12px]"
          value={note}
          maxLength={120}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && changed && saveNote()}
          placeholder={t('Optional role note (e.g. Strict code review, backup account)')}
        />
        {changed && (
          <Button size="sm" variant="secondary" onClick={saveNote}>
            {t('Save')}
          </Button>
        )}
      </div>
    </div>
  )
}

/** The colours an agent can be marked with, and none: its mark in the model picker wears it. */
function AccentSwatches({ id, current }: { id: string; current: string | null }) {
  const swatch = (color: string | null, name: string) => {
    const on = (color?.toLowerCase() ?? null) === (current?.toLowerCase() ?? null)
    return (
      <button
        key={name}
        type="button"
        aria-label={t(name)}
        title={t(name)}
        onClick={() => void patchConfig(accentPatch(id, color))}
        className={cn(
          'flex size-[22px] items-center justify-center rounded-full border-2 hover:opacity-70',
          on ? 'border-foreground' : 'border-transparent',
        )}
      >
        {color ? (
          <span className="size-4 rounded-full" style={{ background: color }} />
        ) : (
          <span className="flex size-4 items-center justify-center rounded-full border">
            <X className="size-2.5 text-muted-foreground" />
          </span>
        )}
      </button>
    )
  }
  return (
    <div className="flex flex-wrap gap-1">
      {swatch(null, 'No color')}
      {AGENT_ACCENTS.map(([hex, name]) => swatch(hex, name))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Models: favourites, order, shown in the picker or not

const FILTER_THRESHOLD = 8

interface Listed {
  id: string
  name: string
  reported: boolean
}

/**
 * The plan the provider's account is on, as its CLI tells it (Antigravity's):
 * its models are the plan's, so a plan that can be raised says more come
 * with a higher one, and where to raise it.
 */
function PlanNote({ plan }: { plan: ProviderPlan }) {
  const link = plan.upgradeUri
  return (
    <div
      data-testid="provider-plan"
      className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground"
    >
      <span>{tf('Plan: {}', plan.name)}</span>
      {link && (
        <>
          <span>·</span>
          <span>{t('A higher plan offers more models')}</span>
          <button
            type="button"
            className="inline-flex items-center gap-0.5 font-medium text-foreground hover:underline"
            onClick={() => void window.aries.openExternal(link)}
          >
            {t('Upgrade plan')}
            <ExternalLink className="size-3" />
          </button>
        </>
      )}
    </div>
  )
}

function ModelsSection({ provider: p, family }: { provider: Provider; family: string }) {
  const s = useSettings()
  const local = useLocal((st) => st.models)
  const [filter, setFilter] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  // A row toggled on its own keeps its place until a bulk toggle or the row opens again.
  const [held, setHeld] = useState<Record<string, boolean>>({})
  const raw = offeredModels(p, localModels(p.id, local))
  const prefix = `${p.id}:`
  const favs = s.favoriteModels
  const order = s.modelOrder[p.id] ?? []
  const hidden = s.hiddenModels[p.id] ?? []
  const isFav = (id: string) => favs.includes(`${prefix}${id}`)
  const isHidden = (id: string) => hidden.includes(id)
  const placedHidden = (id: string) => held[id] ?? isHidden(id)
  const unreportedFavs = favs.filter((k) => k.startsWith(prefix) && !raw.some((m) => m.id === k.slice(prefix.length)))
  const favCount = raw.filter((m) => isFav(m.id)).length + unreportedFavs.length
  const hiddenCount = raw.filter((m) => isHidden(m.id)).length
  const allHidden = raw.length > 0 && raw.every((m) => isHidden(m.id))
  const showFilter = raw.length > FILTER_THRESHOLD

  const setOrder = (next: string[]) => updateSettings({ modelOrder: { ...s.modelOrder, [p.id]: next } })
  const setHidden = (ids: string[], hide: boolean) => {
    const now = new Set(hidden)
    for (const id of ids) {
      if (hide) now.add(id)
      else now.delete(id)
    }
    updateSettings({ hiddenModels: { ...s.hiddenModels, [p.id]: [...now] } })
  }
  const toggleFav = (id: string) => {
    const key = `${prefix}${id}`
    updateSettings({ favoriteModels: favs.includes(key) ? favs.filter((k) => k !== key) : [...favs, key] })
  }

  const stats = [tf('{} models', raw.length)]
  if (favCount > 0) stats.push(tf('{} favorites', favCount))
  if (hiddenCount > 0) stats.push(tf('{} hidden', hiddenCount))

  let display: Listed[] = raw.map((m) => ({ id: m.id, name: m.name, reported: true }))
  for (const k of unreportedFavs)
    display.push({ id: k.slice(prefix.length), name: k.slice(prefix.length), reported: false })
  display = groupProviderModels(display, (m) => m.id, isFav, placedHidden, order)
  const groupOf = (m: Listed) => (isFav(m.id) ? 0 : m.reported && placedHidden(m.id) ? 2 : 1)
  const needle = filter.trim().toLowerCase()
  const filtering = showFilter && !!needle
  const visible = display
    .map((m, idx) => ({ m, idx }))
    .filter(({ m }) => !filtering || m.name.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle))
  const ids = display.map((m) => m.id)

  const small = 'h-6 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-accent'
  return (
    <div className="mt-1 flex flex-col gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] font-medium">{t('Models')}</span>
        <span className="text-[11px] text-muted-foreground">{stats.join(' · ')}</span>
        <span className="flex-1" />
        {(family === 'antigravity' || family === 'claude' || family === 'grok') && providerAvailable(p) && (
          <button
            type="button"
            disabled={refreshing}
            className={cn(small, 'inline-flex items-center gap-1 disabled:opacity-50')}
            onClick={() => {
              setRefreshing(true)
              void refreshProviderModels(p.id).finally(() => setRefreshing(false))
            }}
          >
            <RotateCw className={cn('size-3', refreshing && 'animate-spin')} />
            {t('Refresh')}
          </button>
        )}
        {order.length > 0 && (
          <button type="button" className={small} onClick={() => setOrder([])}>
            {t('Reset order')}
          </button>
        )}
        {raw.length > 0 && (
          <button
            type="button"
            className={small}
            onClick={() => {
              setHeld({})
              setHidden(
                raw.map((m) => m.id),
                !allHidden,
              )
            }}
          >
            {allHidden ? t('Show all') : t('Hide all')}
          </button>
        )}
      </div>
      {p.plan && <PlanNote plan={p.plan} />}
      {showFilter && (
        <div className="flex items-center gap-2">
          <Input
            className="h-8 w-[220px]"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('Filter models…')}
          />
          {filter && (
            <Button size="icon-xs" variant="ghost" aria-label={t('Clear')} onClick={() => setFilter('')}>
              <X />
            </Button>
          )}
        </div>
      )}
      {visible.length === 0 ? (
        <div className="rounded-lg border bg-card px-3 py-2 text-[11px] text-muted-foreground">
          {filtering ? t('No matching models') : t('No models reported for this provider yet')}
        </div>
      ) : (
        <div className="scroll-thin max-h-[280px] overflow-y-auto rounded-lg border bg-card">
          <div className="flex flex-col gap-0.5 p-1">
            {visible.map(({ m, idx }, pos) => {
              const g = groupOf(m)
              const starts = pos === 0 || groupOf(visible[pos - 1].m) !== g
              const heading = !starts
                ? null
                : g === 0 && favCount > 0
                  ? t('Favorites')
                  : g === 1 && favCount > 0
                    ? t('All')
                    : g === 2
                      ? t('Hidden from picker')
                      : null
              const fav = g === 0
              const mHidden = m.reported && isHidden(m.id)
              const up = !filtering && idx > 0 && groupOf(display[idx - 1]) === g
              const down = !filtering && idx + 1 < display.length && groupOf(display[idx + 1]) === g
              const swap = (a: number, b: number) => {
                const next = [...ids]
                ;[next[a], next[b]] = [next[b], next[a]]
                setOrder(next)
              }
              return (
                <div key={m.id}>
                  {heading && (
                    <div
                      className={cn(
                        'px-2 pb-0.5 text-[11px] font-medium text-muted-foreground/70',
                        pos === 0 ? 'pt-1' : 'pt-2.5',
                      )}
                    >
                      {heading}
                    </div>
                  )}
                  <div
                    className={cn(
                      'group flex h-[34px] items-center gap-2 rounded-md px-2 hover:bg-accent/60',
                      mHidden && 'opacity-55',
                    )}
                  >
                    <Tip label={fav ? t('Remove from favorites') : t('Add to favorites')}>
                      <button
                        type="button"
                        aria-label={fav ? t('Remove from favorites') : t('Add to favorites')}
                        className="flex size-6 items-center justify-center rounded-md hover:bg-accent"
                        onClick={() => toggleFav(m.id)}
                      >
                        <Star
                          className={cn('size-[13px]', fav ? 'fill-warning text-warning' : 'text-muted-foreground/60')}
                        />
                      </button>
                    </Tip>
                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span
                        className={cn('truncate text-[12px]', mHidden ? 'text-muted-foreground' : 'text-foreground')}
                      >
                        {m.name}
                      </span>
                      {m.id !== m.name && (
                        <span className="truncate font-mono text-[11px] text-muted-foreground/70">{m.id}</span>
                      )}
                    </span>
                    {!mHidden && !filtering && (
                      <span className="flex shrink-0 items-center gap-0.5">
                        <Tip label={t('Move up')}>
                          <button
                            type="button"
                            aria-label={t('Move up')}
                            disabled={!up}
                            onClick={() => swap(idx, idx - 1)}
                            className={cn(
                              'flex size-[22px] items-center justify-center rounded-md',
                              up ? 'hover:bg-accent' : 'opacity-25',
                            )}
                          >
                            <ArrowUp className="size-3 text-muted-foreground" />
                          </button>
                        </Tip>
                        <Tip label={t('Move down')}>
                          <button
                            type="button"
                            aria-label={t('Move down')}
                            disabled={!down}
                            onClick={() => swap(idx, idx + 1)}
                            className={cn(
                              'flex size-[22px] items-center justify-center rounded-md',
                              down ? 'hover:bg-accent' : 'opacity-25',
                            )}
                          >
                            <ArrowDown className="size-3 text-muted-foreground" />
                          </button>
                        </Tip>
                      </span>
                    )}
                    {m.reported && (
                      <Tip label={mHidden ? t('Hidden from picker') : t('Shown in picker')}>
                        <span>
                          <Switch
                            checked={!mHidden}
                            aria-label={mHidden ? t('Hidden from picker') : t('Shown in picker')}
                            onCheckedChange={(shown) => {
                              setHeld((h) => (m.id in h ? h : { ...h, [m.id]: mHidden }))
                              setHidden([m.id], !shown)
                            }}
                          />
                        </span>
                      </Tip>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function Tip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

// ---------------------------------------------------------------------------
// Signing in

type Brand = 'chatgpt' | 'google' | 'agyConnect' | 'grok'
/** Signing in from here (`command`: the same in a terminal, should it not finish here), or in a terminal. */
type Way = { kind: 'app'; brand: Brand; command?: string } | { kind: 'command'; command: string }

/** How `p` signs in, when it says it is not signed in; `null` when it is, or runs on an endpoint's key. */
function signInWay(p: Provider, d: Diagnostic | undefined, config: Json | null, family: string): Way | null {
  const entry = (config?.providers as Json | undefined)?.[p.id] as Json | undefined
  const env = (entry?.env as Json | undefined) ?? {}
  if (env.ANTHROPIC_BASE_URL !== undefined || env.OPENAI_BASE_URL !== undefined) return null
  const mine = createdByAries(config, p.id)
  // Grok Build says itself whether it is signed in (its CLI on the host,
  // asked by the service): its own sign-in once it says it is not, into its own folder.
  if (family === 'grok') {
    if (!d?.path || !d.login || d.login.signedIn) return null
    const home = typeof env.GROK_HOME === 'string' ? env.GROK_HOME : d.files
    const command = `${home ? `GROK_HOME=${shellQuote(home)} ` : ''}${shellQuote(d.path)} login`
    return { kind: 'app', brand: 'grok', command }
  }
  // DeepSeek Harness runs on a key and an endpoint, set in its own form.
  if (family === 'dsh') return null
  const signedOut = d?.login ? !d.login.signedIn : mine && !providerAvailable(p)
  if (!signedOut) return null
  const dir = (v: string) => (typeof env[v] === 'string' ? (env[v] as string) : d?.files)
  switch (family) {
    case 'codex':
      return { kind: 'app', brand: 'chatgpt' }
    case 'claude': {
      if (mine) {
        const folder = dir('CLAUDE_CONFIG_DIR')
        return folder ? { kind: 'command', command: loginCommand('claude', folder) } : null
      }
      return d?.path ? { kind: 'command', command: `'${d.path.replace(/'/g, '')}' auth login` } : null
    }
    case 'gemini': {
      const folder = mine ? dir('GEMINI_CLI_HOME') : undefined
      return folder ? { kind: 'command', command: loginCommand('gemini', folder) } : null
    }
    case 'antigravity': {
      const method = (typeof entry?.authMethod === 'string' ? entry.authMethod : undefined) ?? d?.login?.method
      if (!method || method.startsWith('oauth')) return { kind: 'app', brand: 'google' }
      if (d?.login?.status === 'unknown') return { kind: 'app', brand: 'agyConnect' }
      return null
    }
  }
  return null
}

/**
 * DeepSeek Harness's endpoint and key, kept as its `DEEPSEEK_BASE_URL` and
 * `DEEPSEEK_API_KEY` in the service's config: the key is typed to set or
 * replace it and never shown again.
 */
function DshKeyForm({ id, config, signedIn }: { id: string; config: Json | null; signedIn: boolean }) {
  const saved = dshEndpointOf(config, id)
  const [url, setUrl] = useState(saved.baseUrl)
  const [key, setKey] = useState('')
  const problem = dshEndpointProblem(url, key, saved.hasKey)
  const changed = url.trim() !== saved.baseUrl || !!key.trim()
  const save = () => {
    void patchConfig(dshEndpointPatch(id, url, key), t('Could not save the setting'))
    setKey('')
    notify(t('Saved'))
  }
  return (
    <div className="flex max-w-[420px] flex-col gap-2">
      <Input
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder={DSH_BASE_URL}
        aria-label={t('Base URL')}
      />
      <Input
        type="password"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder={saved.hasKey ? t('Saved. Type a new key to replace it') : t('API key')}
        aria-label={t('API key')}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!changed || !!problem} onClick={save}>
          {t('Save')}
        </Button>
        <Muted>
          {changed && problem
            ? t(problem)
            : saved.hasKey || signedIn
              ? t('Leave the base URL empty for DeepSeek’s own API')
              : t('Base URL and API key, kept in the service’s config file on that computer')}
        </Muted>
      </div>
    </div>
  )
}

function SignInBlock({ id, way }: { id: string; way: Way }) {
  if (way.kind === 'app') return <AppSignIn id={id} brand={way.brand} command={way.command} />
  return (
    <div className="flex flex-col gap-2">
      {isThisMac() && (
        <div>
          <Button size="sm" onClick={() => void window.aries.runInTerminal(way.command)}>
            <Terminal />
            {t('Sign in in Terminal')}
          </Button>
        </div>
      )}
      <Muted>{t('Or run it on that computer yourself:')}</Muted>
      <CommandBox command={way.command} />
    </div>
  )
}

function CommandBox({ command }: { command: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-muted py-1 pr-1 pl-3">
      <code className="selectable min-w-0 flex-1 font-mono text-[12px] break-all">{command}</code>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={t('Copy')}
        onClick={() => void navigator.clipboard.writeText(command).then(() => notify(t('Command copied')))}
      >
        <Copy />
      </Button>
    </div>
  )
}

/**
 * The CLI's own sign-in, started here: Codex's to ChatGPT, Antigravity's to Google,
 * Grok Build's with a code confirmed on xAI's page; where it stands, as it goes.
 */
function AppSignIn({ id, brand, command }: { id: string; brand: Brand; command?: string }) {
  const state = usePages((s) => s.signIns[id])
  const [reply, setReply] = useState('')
  // From another computer than the host, ChatGPT's sign-in takes a code on any device.
  const device = brand === 'chatgpt' && !isThisMac()
  const [label, family] =
    brand === 'chatgpt'
      ? [t('Continue with ChatGPT'), 'codex']
      : brand === 'google'
        ? [t('Continue with Google'), 'antigravity']
        : brand === 'grok'
          ? [t('Continue with Grok'), 'grok']
          : [t('Connect and load models'), 'antigravity']
  const start = () => void signIn(id, device)
  const cancel = (
    <Button size="sm" variant="ghost" onClick={() => cancelSignIn(id)}>
      {t('Cancel')}
    </Button>
  )
  const mark = <ProviderMark family={family} size={14} />
  if (!state)
    return (
      <Button size="sm" onClick={start}>
        {mark}
        {label}
      </Button>
    )
  if (state.step === 'failed')
    return (
      <div className="flex flex-col gap-2">
        <span className="text-[12px] text-destructive">{tf('The sign-in did not finish: {}', state.error)}</span>
        <div>
          <Button size="sm" onClick={start}>
            {mark}
            {t('Try again')}
          </Button>
        </div>
        {command && <SignInBlock id={id} way={{ kind: 'command', command }} />}
      </div>
    )
  if (state.step === 'starting' || state.step === 'verifying')
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Spinner className="size-3.5" />
        <Muted>
          {state.step === 'starting' ? t('Opening the sign-in…') : t('Verifying sign-in and loading models…')}
        </Muted>
        {cancel}
      </div>
    )
  if (state.step === 'done')
    return (
      <span className="flex items-center gap-1.5 text-[12px] text-success">
        <Check className="size-3.5" />
        {t('Signed in')}
      </span>
    )
  if (state.code)
    return (
      <div className="flex flex-col gap-2">
        <Muted className="selectable">
          {brand === 'grok'
            ? tf('On any device, open {} and check that it shows this code:', state.url)
            : tf('On any device, open {} and enter this code:', state.url)}
        </Muted>
        <div className="flex flex-wrap items-center gap-2">
          <span className="selectable font-mono text-[16px] font-semibold">{state.code}</span>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('Copy')}
            onClick={() => void navigator.clipboard.writeText(state.code!).then(() => notify(t('Code copied')))}
          >
            <Copy />
          </Button>
          {brand === 'grok' && (
            <Button size="sm" variant="outline" onClick={() => void window.aries.openExternal(state.url)}>
              <ExternalLink />
              {t('Open the page')}
            </Button>
          )}
          {cancel}
        </div>
      </div>
    )
  const send = () => reply.trim() && void sendSignInReply(id, reply.trim())
  return (
    <div className="flex flex-col gap-2">
      <Muted>
        {state.codeLogin
          ? t(
              "Finish signing in in your browser, then paste the code from the Antigravity page (or that page's full URL) here:",
            )
          : t('Finish signing in in your browser. Choose the account this provider is for')}
      </Muted>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => void window.aries.openExternal(state.url)}>
          <ExternalLink />
          {t('Open the page again')}
        </Button>
        {state.codeLogin && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void navigator.clipboard.writeText(state.url).then(() => notify(t('Link copied')))}
          >
            <Copy />
            {t('Copy link')}
          </Button>
        )}
        {cancel}
      </div>
      {state.paste && (
        <div className="flex flex-col gap-1">
          {!state.codeLogin && (
            <Muted>{t('Signing in on another device? Paste the address its page went to after you signed in:')}</Muted>
          )}
          <div className="flex items-center gap-2">
            <Input
              className="h-8 flex-1 font-mono"
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && send()}
              placeholder={
                state.codeLogin
                  ? 'Code or https://antigravity.google/oauth-callback?…'
                  : 'http://127.0.0.1:…/?state=…&code=…'
              }
            />
            <Button size="sm" variant="secondary" disabled={!reply.trim()} onClick={send}>
              {t('Send')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Adding a provider, in steps

type Kind = { kind: 'account'; base: Base } | { kind: 'endpoint'; preset: number | null }
const sameKind = (a: Kind, b: Kind) =>
  a.kind === 'account' && b.kind === 'account'
    ? a.base === b.base
    : a.kind === 'endpoint' && b.kind === 'endpoint' && a.preset === b.preset

const Hint = ({ children, className }: { children: ReactNode; className?: string }) => (
  <p className={cn('text-[12px] leading-[18px] text-muted-foreground', className)}>{children}</p>
)

function Labelled({ label, about, children }: { label: string; about: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12px] font-medium">{label}</span>
      {children}
      <span className="text-[11px] text-muted-foreground">{about}</span>
    </div>
  )
}

/**
 * The models of an API endpoint: typed, or picked from the list the endpoint
 * itself gives once its address and key are in.
 */
function ModelsField({
  base,
  endpoint,
  apiKey,
  value,
  onChange,
  placeholder,
  about,
}: {
  base: 'claude' | 'codex'
  endpoint: string
  apiKey: string
  value: string
  onChange: (text: string) => void
  placeholder: string
  about: string
}) {
  const [offered, setOffered] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  // Another endpoint lists other models.
  useEffect(() => {
    setOffered(null)
    setError(null)
    setFilter('')
  }, [base, endpoint])
  const ready = /^https?:\/\/\S+$/.test(endpoint.trim()) && !!apiKey.trim()
  const load = () => {
    setBusy(true)
    setError(null)
    const asked = `${base} ${endpoint}`
    void window.aries.settings
      .endpointModels(base, endpoint, apiKey)
      .then((r) => {
        if (asked !== `${base} ${endpoint}`) return
        if (r.ok) setOffered(r.ids)
        else setError(r.error)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }
  const chosen = parseModels(value).map(([m]) => m)
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = (offered ?? []).filter((id) => words.every((w) => id.toLowerCase().includes(w)))
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium">{t('Models')}</span>
        <Button
          data-testid="provider-fetch-models"
          size="sm"
          variant="outline"
          disabled={!ready || busy}
          onClick={load}
        >
          {busy && <Spinner className="size-3.5" />}
          {t('Fetch from the endpoint')}
        </Button>
      </div>
      <Input
        data-testid="provider-models"
        className="font-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
      />
      <span className="text-[11px] text-muted-foreground">
        {ready || offered ? about : `${about}. ${t('With the address and the key in, the endpoint can list them')}`}
      </span>
      {error && <Hint className="text-warning">{tf('The endpoint did not list its models: {}', error)}</Hint>}
      {offered && (
        <div className="flex flex-col gap-1.5 rounded-lg border p-2">
          {offered.length > 12 && (
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={tf('Filter {} models', String(offered.length))}
            />
          )}
          <div data-testid="provider-offered-models" className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
            {shown.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={chosen.includes(id)}
                onClick={() => onChange(toggleModel(value, id))}
                className={cn(
                  'rounded-md border px-2 py-0.5 font-mono text-[11px] hover:bg-accent/60',
                  chosen.includes(id) ? 'border-primary bg-primary/10' : 'text-muted-foreground',
                )}
              >
                {id}
              </button>
            ))}
            {!shown.length && <span className="text-[11px] text-muted-foreground">{t('None match')}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

export function AddProviderDialog({ onClose }: { onClose: () => void }) {
  const providers = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const diagnostics = usePages((s) => s.diagnostics)
  const home = useAgentHome()
  const [kind, setKind] = useState<Kind>({ kind: 'account', base: 'claude' })
  const [more, setMore] = useState(false)
  const [step, setStep] = useState(0)
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [base, setBase] = useState<Base>('claude')
  const [url, setUrl] = useState('')
  const [models, setModels] = useState('')
  const [key, setKey] = useState('')
  const [agyAuth, setAgyAuth] = useState<AgyAuth>('oauth-personal')
  const [project, setProject] = useState('')
  const [location, setLocation] = useState('')
  const [added, setAdded] = useState<{ id: string; label: string; base: Base; dir: string } | null>(null)
  const ids = providers.map((p) => p.id)

  const plan = kind.kind === 'account' ? accountIdAndDir(kind.base, name, ids, config, home) : null
  const folder = kind.kind === 'account' ? (dir.trim() ? dir : plan![1]) : ''
  const target = kind.kind === 'account' ? absoluteDir(folder, home) : null
  const endpoint = useMemo((): [string, KeyInstance] | null => {
    if (kind.kind !== 'endpoint') return null
    const p = kind.preset !== null ? PRESETS[kind.preset] : undefined
    const label = name.trim() || p?.label || ''
    const b = p?.base ?? base
    const id = newId(label, p?.id ?? 'custom', ids)
    return [
      id,
      {
        label,
        base: b,
        // A preset's address can be replaced, for a proxy that serves the same API.
        baseUrl: url.trim() || p?.baseUrl || '',
        key,
        ...(p ? presetWithModels(p, parseModels(models)) : { models: parseModels(models), extraEnv: [] }),
        claudeDir: b === 'claude' ? absoluteDir(`~/.claude-${id}`, home) : null,
        webSearch: p?.webSearch,
      },
    ]
  }, [kind, name, base, url, key, models, ids.join(','), home])

  const problem = (() => {
    if (kind.kind === 'account') {
      if (!name.trim()) return t('Give it a name')
      if (!target) return t("Use a full path: Aries does not know that computer's home folder")
      const other = sameFolder(config, kind.base, target)
      if (other) return tf('“{}” already uses this folder: it would be the same account twice', other)
      if (kind.base === 'antigravity') {
        const pr = agyProblem(agyAuth, key, project)
        return pr ? t(pr) : null
      }
      return null
    }
    const pr = endpoint ? keyInstanceProblem(endpoint[1]) : null
    return pr ? t(pr) : null
  })()

  const add = () => {
    if (problem) return
    if (kind.kind === 'account') {
      if (!target) return
      const [id] = accountIdAndDir(kind.base, name, ids, config, home)
      const label = `${BASE_LABEL[kind.base]} (${name.trim()})`
      void patchConfig(
        kind.base === 'antigravity'
          ? agyPatch(id, label, target, agyAuth, key, project, location)
          : accountPatch(id, kind.base, label, target),
      )
      clearSignIn(id)
      setAdded({ id, label, base: kind.base, dir: target })
      setStep(2)
      return
    }
    if (!endpoint) return
    void patchConfig(keyInstancePatch(endpoint[0], endpoint[1]))
    notify(tf('Added “{}”', endpoint[1].label))
    onClose()
  }

  const steps = kind.kind === 'account' ? ['Provider', 'Details', 'Sign in'] : ['Provider', 'Details']
  // A word on more accounts when one of this CLI is signed in already.
  const secondAccount =
    kind.kind === 'account' &&
    providers.some((p) => {
      const d = diagnostics[p.id]
      return familyOf(config, p.id) === kind.base && d && d !== 'loading' && d.login?.signedIn
    })

  const card = (k: Kind, family: string, label: string, note: string) => {
    const selected = sameKind(kind, k)
    return (
      <button
        type="button"
        onClick={() => {
          if (!selected) {
            setUrl('')
            setModels('')
          }
          setKind(k)
        }}
        className={cn(
          'flex min-h-[62px] w-full min-w-0 items-center gap-3 rounded-lg border px-4 py-3 text-left hover:bg-accent/60',
          selected ? 'border-primary bg-primary/[0.06]' : 'bg-card',
        )}
      >
        <ProviderMark family={family} size={18} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-[14px] font-medium">{t(label)}</span>
          <span className="truncate text-[11px] text-muted-foreground">{t(note)}</span>
        </span>
        {selected && <Check className="size-3.5 text-primary" />}
      </button>
    )
  }
  const pair = (a: ReactNode, b?: ReactNode) => (
    <div className="grid grid-cols-2 gap-3">
      <div className="min-w-0">{a}</div>
      <div className="min-w-0">{b}</div>
    </div>
  )
  const endpointCards = [
    ...PRESETS.map((p, i) =>
      card({ kind: 'endpoint', preset: i }, p.base === 'codex' ? 'codex' : 'claude', p.label, 'API key'),
    ),
    card({ kind: 'endpoint', preset: null }, 'custom', 'Custom endpoint', 'API key'),
  ]

  return (
    <Sheet title={t('Add provider')} width={600} onOpenChange={(o) => !o && onClose()}>
      <Hint>
        {t('Another account, signed in on its own, or an API endpoint. Aries never switches accounts on its own')}
      </Hint>
      <div className="flex gap-2">
        {steps.map((label, i) => {
          const current = i === step
          const done = i < step
          return (
            <div
              key={label}
              className={cn(
                'flex flex-1 items-center gap-2 rounded-lg border px-3 py-2',
                current ? 'border-primary bg-primary/[0.06]' : 'bg-card',
              )}
            >
              <span
                className={cn(
                  'flex size-5 items-center justify-center rounded-full border text-[11px]',
                  current || done ? 'border-primary text-primary' : 'text-muted-foreground',
                )}
              >
                {done ? <Check className="size-3" /> : i + 1}
              </span>
              <span className={cn('text-[12px] font-medium', current ? 'text-foreground' : 'text-muted-foreground')}>
                {t(label)}
              </span>
            </div>
          )
        })}
      </div>
      <div className="scroll-thin -mx-1 flex max-h-[60vh] flex-col gap-3 overflow-x-hidden overflow-y-auto px-1">
        {step === 0 && (
          <>
            <div className="text-[12px] font-medium text-muted-foreground">{t('Accounts')}</div>
            {pair(
              card({ kind: 'account', base: 'claude' }, 'claude', 'Claude Code', 'Claude account'),
              card({ kind: 'account', base: 'codex' }, 'codex', 'Codex', 'ChatGPT account'),
            )}
            {pair(
              card({ kind: 'account', base: 'antigravity' }, 'antigravity', 'Antigravity', 'Google account'),
              card({ kind: 'account', base: 'grok' }, 'grok', 'Grok Build', 'Grok account'),
            )}
            <div className="flex flex-col gap-2">
              <div>
                <Button size="sm" variant="ghost" onClick={() => setMore((m) => !m)}>
                  {more ? <ChevronUp /> : <ChevronDown />}
                  {more ? t('Show less') : t('Show more')}
                </Button>
              </div>
              {more && pair(card({ kind: 'account', base: 'gemini' }, 'gemini', 'Gemini CLI', 'Gemini CLI account'))}
            </div>
            <div className="text-[12px] font-medium text-muted-foreground">{t('API endpoints')}</div>
            {endpointCards.map((c, i) => (i % 2 === 0 ? <div key={i}>{pair(c, endpointCards[i + 1])}</div> : null))}
          </>
        )}
        {step === 1 && kind.kind === 'account' && (
          <>
            {secondAccount && (
              <div className="flex items-start gap-2 rounded-lg bg-primary/[0.06] p-3">
                <Info className="mt-0.5 size-3.5 shrink-0 text-primary" />
                <span className="flex-1 text-[12px]">
                  {tf(
                    "A separate work account is fine. Aries does not manage a pile of {} accounts and never switches between them on its own: switching to get around a plan's limits can get them banned",
                    BASE_LABEL[kind.base],
                  )}
                </span>
              </div>
            )}
            <Labelled label={t('Name')} about={t('Shown in the provider list and the model picker')}>
              <Input
                data-testid="provider-name"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('e.g. Work')}
              />
            </Labelled>
            <Labelled
              label={t('Config folder')}
              about={t('Where this account keeps its sign-in and settings, on that computer')}
            >
              <Input
                className="font-mono"
                value={dir}
                onChange={(e) => setDir(e.target.value)}
                placeholder={plan?.[1]}
              />
            </Labelled>
            <Hint>
              {target
                ? tf('Its config folder on that computer: {}', target)
                : t("Use a full path: Aries does not know that computer's home folder")}
            </Hint>
            {kind.base === 'antigravity' && (
              <>
                <Labelled
                  label={t('How it signs in')}
                  about={t('A Google account uses its subscription; an API key and Agent Platform are billed by use')}
                >
                  <Seg<AgyAuth>
                    className="max-w-full [&>button]:px-2 [&>button]:text-[13px]"
                    value={agyAuth}
                    onChange={setAgyAuth}
                    options={AGY_AUTHS.map((a) => ({
                      id: a,
                      label:
                        a === 'oauth-personal'
                          ? t('Google account')
                          : a === 'oauth-business'
                            ? 'Gemini Enterprise'
                            : a === 'gemini-api-key'
                              ? t('Gemini API key')
                              : 'Agent Platform (Vertex AI)',
                    }))}
                  />
                </Labelled>
                {(agyAuth === 'gemini-api-key' || agyAuth === 'agent-platform') && (
                  <Labelled
                    label={t('API key')}
                    about={
                      agyAuth === 'gemini-api-key'
                        ? t('A Gemini or Vertex AI express key, kept on that computer')
                        : t("Optional: without one, the project below and that computer's Google Cloud sign-in")
                    }
                  >
                    <Input
                      type="password"
                      value={key}
                      onChange={(e) => setKey(e.target.value)}
                      placeholder={t('API key')}
                    />
                  </Labelled>
                )}
                {(agyAuth === 'oauth-business' || agyAuth === 'agent-platform') && (
                  <>
                    <Labelled
                      label={t('Google Cloud project')}
                      about={
                        agyAuth === 'oauth-business'
                          ? t('Gemini Enterprise needs it')
                          : t('Used when there is no API key')
                      }
                    >
                      <Input
                        className="font-mono"
                        value={project}
                        onChange={(e) => setProject(e.target.value)}
                        placeholder="my-project-id"
                      />
                    </Labelled>
                    <Labelled label={t('Google Cloud location')} about={t('The region it runs in')}>
                      <Input
                        className="font-mono"
                        value={location}
                        onChange={(e) => setLocation(e.target.value)}
                        placeholder="us-central1"
                      />
                    </Labelled>
                  </>
                )}
              </>
            )}
          </>
        )}
        {step === 1 && kind.kind === 'endpoint' && (
          <>
            {kind.preset !== null ? (
              <>
                <Labelled
                  label={t('Endpoint')}
                  about={t('Leave empty for the official address, or enter a proxy that serves the same API')}
                >
                  <Input
                    data-testid="provider-preset-endpoint"
                    className="font-mono"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={PRESETS[kind.preset].baseUrl}
                  />
                </Labelled>
                <ModelsField
                  base={PRESETS[kind.preset].base === 'codex' ? 'codex' : 'claude'}
                  endpoint={url.trim() || PRESETS[kind.preset].baseUrl}
                  apiKey={key}
                  value={models}
                  onChange={setModels}
                  placeholder={PRESETS[kind.preset].models.map(([m]) => m).join(', ')}
                  about={t('Leave empty for its own models, or list the ids the proxy serves, the default first')}
                />
              </>
            ) : (
              <>
                <div>
                  <Seg<Base>
                    value={base}
                    onChange={setBase}
                    options={[
                      { id: 'claude', label: BASE_LABEL.claude },
                      { id: 'codex', label: BASE_LABEL.codex },
                    ]}
                  />
                </div>
                <Labelled label={t('Endpoint')} about={t('Its address, as the CLI asks it')}>
                  <Input
                    className="font-mono"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={
                      base === 'claude'
                        ? t('Anthropic-compatible endpoint, e.g. https://example.com/anthropic')
                        : t('OpenAI Responses endpoint, e.g. https://example.com/v1')
                    }
                  />
                </Labelled>
                <ModelsField
                  base={base === 'codex' ? 'codex' : 'claude'}
                  endpoint={url}
                  apiKey={key}
                  value={models}
                  onChange={setModels}
                  placeholder={t('Model ids, the default first, e.g. model-a, model-b')}
                  about={t('Their ids, the default first')}
                />
              </>
            )}
            <Labelled label={t('Name')} about={t('Shown in the provider list and the model picker')}>
              <Input
                data-testid="provider-name"
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={kind.preset !== null ? tf('Name (default: {})', PRESETS[kind.preset].label) : t('Name')}
              />
            </Labelled>
            <Labelled
              label={t('API key')}
              about={t("Kept in the service's config file on that computer, like any provider's")}
            >
              <Input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t('API key')} />
            </Labelled>
          </>
        )}
        {step === 2 && added && <SignInStep added={added} agyAuth={agyAuth} />}
      </div>
      {step === 1 && problem && <Hint className="text-warning">{problem}</Hint>}
      <div className="flex justify-end gap-2">
        {step === 0 && (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button onClick={() => setStep(1)}>{t('Next')}</Button>
          </>
        )}
        {step === 1 && (
          <>
            <Button variant="secondary" onClick={() => setStep(0)}>
              {t('Back')}
            </Button>
            <Button disabled={!!problem} onClick={add}>
              <Plus />
              {kind.kind === 'account' && !(kind.base === 'antigravity' && !agyBrowser(agyAuth))
                ? t('Add and sign in')
                : t('Add')}
            </Button>
          </>
        )}
        {step === 2 && <Button onClick={onClose}>{t('Done')}</Button>}
      </div>
    </Sheet>
  )
}

/** The last step of adding an account: installing its CLI when that computer has none (when asked to), then signing it in. */
function SignInStep({
  added,
  agyAuth,
}: {
  added: { id: string; label: string; base: Base; dir: string }
  agyAuth: AgyAuth
}) {
  const providers = useApp((s) => s.providers)
  // The new account as the service lists it, else the CLI it extends (the same program).
  const listed = providers.find((p) => p.id === added.id) ?? providers.find((p) => p.id === added.base)
  if (listed?.status === 'unavailable' && installable(added.base))
    return (
      <div className="flex flex-col gap-3">
        <Hint>
          {tf(
            '“{}” is added. {} is not installed on that computer yet: install it with its own installer, then sign in',
            added.label,
            BASE_LABEL[added.base],
          )}
        </Hint>
        <InstallNews id={added.id} />
        <div className="flex items-center gap-2">
          <InstallButtons id={added.id} />
        </div>
      </div>
    )
  if (added.base === 'antigravity' && !agyBrowser(agyAuth))
    return (
      <Hint>{tf('“{}” is added. It signs in with its key or Google Cloud project when it starts', added.label)}</Hint>
    )
  return (
    <div className="flex flex-col gap-3">
      <Hint>{tf('“{}” is added. Sign it in: it uses this account until you remove it', added.label)}</Hint>
      {added.base === 'codex' ? (
        <AppSignIn id={added.id} brand="chatgpt" />
      ) : added.base === 'antigravity' ? (
        <AppSignIn id={added.id} brand="google" />
      ) : added.base === 'grok' ? (
        <AppSignIn id={added.id} brand="grok" command={loginCommand('grok', added.dir)} />
      ) : (
        <SignInBlock id={added.id} way={{ kind: 'command', command: loginCommand(added.base, added.dir) }} />
      )}
    </div>
  )
}

/** Removing an instance Aries added: its entry leaves the config; its folder and login stay. */
function RemoveAgentDialog({ id, label, onClose }: { id: string; label: string; onClose: () => void }) {
  return (
    <Sheet title={t('Remove agent')} onOpenChange={(o) => !o && onClose()}>
      <Hint>{tf('“{}” leaves the agent list. Its config folder and login stay on that computer', label)}</Hint>
      <Actions onCancel={onClose}>
        <Button
          variant="destructive"
          onClick={() => {
            void patchConfig(removePatch(id))
            onClose()
          }}
        >
          <Trash2 />
          {t('Remove')}
        </Button>
      </Actions>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// New conversations, and text generation

const PERMISSION_CHOICES: {
  id: DefaultPermission
  label: string
  hint: string
  icon: ReactNode
}[] = [
  {
    id: 'default',
    label: 'Agent default',
    hint: 'Each agent uses its own default permission mode',
    icon: <Shield />,
  },
  {
    id: 'ask',
    label: 'Always Ask',
    hint: 'Prompts for approval before edits and commands',
    icon: <Lock />,
  },
  {
    id: 'edits',
    label: 'Accept File Edits',
    hint: 'Approves workspace edits; asks before risky commands',
    icon: <PenLine />,
  },
  {
    id: 'plan',
    label: 'Plan Mode',
    hint: 'Read-only planning before changing files',
    icon: <ListTodo />,
  },
  {
    id: 'auto',
    label: 'Auto mode',
    hint: 'Model classifier reviews permission requests automatically',
    icon: <ShieldCheck />,
  },
  {
    id: 'full',
    label: 'Full Access',
    hint: 'Approves edits and commands without prompting',
    icon: <ShieldOff className="text-warning" />,
  },
]

/** What a new conversation starts with: a model of one of the agents, how hard it thinks, and its default permission. */
export function DefaultModelCard() {
  const providers = useApp((s) => s.providers)
  const s = useSettings()
  const local = useLocal((st) => st.models)
  const d = s.defaultModel
  const available = providers.filter(providerAvailable)
  const p = d ? providers.find((x) => x.id === d.provider) : undefined
  const model = p && d ? offeredModels(p, localModels(p.id, local)).find((m) => m.id === d.model) : undefined
  const label = !d ? t('Last used') : model && p ? `${model.name} · ${p.label}` : d.model
  const groups = [
    {
      items: [
        {
          id: 'last',
          label: t('Last used'),
          hint: t('The model the last conversation was started with'),
          checked: !d,
          onSelect: () => updateSettings({ defaultModel: null }),
        },
      ],
    },
    ...available
      .map((x) => {
        const isFav = (id: string) => s.favoriteModels.includes(`${x.id}:${id}`)
        const list = sortProviderModels(
          offeredModels(x, localModels(x.id, local)),
          (m) => m.id,
          isFav,
          s.modelOrder[x.id] ?? [],
          true,
        )
        return {
          heading: x.label,
          items: list.map((m) => ({
            id: `${x.id}:${m.id}`,
            label: m.name,
            checked: !!d && d.provider === x.id && d.model === m.id,
            onSelect: () => updateSettings({ defaultModel: { provider: x.id, model: m.id, thinking: d?.thinking } }),
          })),
        }
      })
      .filter((g) => g.items.length > 0),
  ]
  const levelNow =
    model && (d?.thinking && model.levels.some(([id]) => id === d.thinking) ? d.thinking : model.defaultLevel)
  const levelLabel = model?.levels.find(([id]) => id === levelNow)?.[1] ?? ''
  const permChoice = PERMISSION_CHOICES.find((c) => c.id === s.defaultPermission) ?? PERMISSION_CHOICES[0]
  return (
    <SCard>
      <SRow
        id="default-model"
        title={t('Default model')}
        hint={t('What a new conversation starts with. It can still be changed in the conversation')}
        reset={
          d ? (
            <SResetButton label={t('Reset to default')} onClick={() => updateSettings({ defaultModel: null })} />
          ) : null
        }
      >
        <Select icon={<Cpu />} label={label} groups={groups} ariaLabel={t('Default model')} />
      </SRow>
      {d && model && model.levels.length > 0 && (
        <SRow title={t('Reasoning')} hint={t('How hard the default model thinks')}>
          <Select
            icon={<Brain />}
            label={levelLabel}
            ariaLabel={t('Reasoning')}
            groups={[
              {
                items: model.levels.map(([id, l]) => ({
                  id,
                  label: l,
                  checked: id === levelNow,
                  onSelect: () => updateSettings({ defaultModel: { ...d, thinking: id } }),
                })),
              },
            ]}
          />
        </SRow>
      )}
      <SRow
        id="default-permission"
        title={t('Permissions')}
        hint={t('Default permission for new conversations. Can still be changed in each chat')}
        reset={
          s.defaultPermission !== 'default' ? (
            <SResetButton
              label={t('Reset to default')}
              onClick={() => updateSettings({ defaultPermission: 'default' })}
            />
          ) : null
        }
      >
        <Select
          icon={permChoice.icon}
          label={t(permChoice.label)}
          ariaLabel={t('Permissions')}
          groups={[
            {
              items: PERMISSION_CHOICES.slice(0, 1).map((c) => ({
                id: c.id,
                label: t(c.label),
                hint: t(c.hint),
                checked: s.defaultPermission === c.id,
                onSelect: () => updateSettings({ defaultPermission: c.id }),
              })),
            },
            {
              items: PERMISSION_CHOICES.slice(1).map((c) => ({
                id: c.id,
                label: t(c.label),
                hint: t(c.hint),
                checked: s.defaultPermission === c.id,
                onSelect: () => updateSettings({ defaultPermission: c.id }),
              })),
            },
          ]}
        />
      </SRow>
    </SCard>
  )
}

const TEXT_GENERATION = '/metadataGeneration/providers'

/** The model the service names chats and branches with; Default leaves the choice to the service. */
export function TextGenerationCard() {
  const providers = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const first = (() => {
    const list = (config?.metadataGeneration as Json | undefined)?.providers
    const f = Array.isArray(list) ? (list[0] as Json | undefined) : undefined
    return f && typeof f.provider === 'string'
      ? { provider: f.provider, model: typeof f.model === 'string' ? f.model : '' }
      : null
  })()
  const set = (choice: { provider: string; model: string } | null) =>
    void patchConfig({ metadataGeneration: { providers: choice ? [choice] : [] } }, t('Could not save the setting'))
  const p = first ? providers.find((x) => x.id === first.provider) : undefined
  const m = p && first ? p.models.find((x) => x.id === first.model) : undefined
  const label = !first ? t('Default') : m && p ? `${m.label} · ${p.label}` : first.model || first.provider
  const groups = [
    {
      items: [
        {
          id: 'default',
          label: t('Default'),
          hint: t('The service picks'),
          checked: !first,
          onSelect: () => set(null),
        },
      ],
    },
    ...providers
      .filter(providerAvailable)
      .map((x) => ({
        heading: x.label,
        items: x.models
          .filter((mm) => (x.id !== 'claude' || !mm.id.includes('/')) && !forbiddenModel(mm.id, mm.label))
          .map((mm) => ({
            id: `${x.id}:${mm.id}`,
            label: mm.label,
            checked: !!first && first.provider === x.id && first.model === mm.id,
            onSelect: () => set({ provider: x.id, model: mm.id }),
          })),
      }))
      .filter((g) => g.items.length > 0),
  ]
  void TEXT_GENERATION
  return (
    <SCard>
      <SRow
        id="text-generation"
        title={t('Text generation model')}
        hint={t('Names chats and branches. A small, fast model is plenty and costs less')}
        reset={first ? <SResetButton label={t('Reset to default')} onClick={() => set(null)} /> : null}
      >
        {config ? (
          <Select icon={<Cpu />} label={label} groups={groups} ariaLabel={t('Text generation model')} />
        ) : (
          <Spinner />
        )}
      </SRow>
    </SCard>
  )
}
