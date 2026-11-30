// Settings (⌘,): how this app behaves (sending, notifications, appearance),
// the coding agents the service runs (on and off, signed in or not), and
// the service itself (its version, update and restart, how its agents
// behave, the prompt added to each).

import {
  Bot,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  LogOut,
  Monitor,
  Moon,
  Palette,
  RotateCw,
  Server,
  SlidersHorizontal,
  Sun,
  Trash2,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { type Provider, providerAvailable } from '@/lib/model'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, notify, showPage, useApp } from '@/store/app'
import { type SendBehavior, type Settings, updateSettings, useSettings } from '@/store/settings'
import { type Diagnostic, methodLabel } from './records'
import {
  cancelSignIn,
  configAt,
  loadConfig,
  loadDiagnostic,
  patchConfig,
  refreshProviders,
  sendSignInReply,
  setConfig,
  signIn,
  signOut,
  usePages,
} from './store'
import { Badge, Card, Confirm, Dot, ErrorLine, Input, Keys, Row, Section, Segmented, Spinner, Switch, Textarea } from '@/components/blocks'

type Json = Record<string, unknown>
type Tab = 'general' | 'appearance' | 'agents' | 'service'

const TABS: { id: Tab; label: string; icon: ReactNode; about: string }[] = [
  { id: 'general', label: 'General', icon: <SlidersHorizontal />, about: 'Sending, notifications and the keyboard.' },
  { id: 'appearance', label: 'Appearance', icon: <Palette />, about: 'Light or dark, and how diffs are laid out.' },
  { id: 'agents', label: 'Agents', icon: <Bot />, about: 'The coding agents this computer runs, and how each signs in.' },
  { id: 'service', label: 'Service', icon: <Server />, about: 'The Sophon service on this computer and how its agents behave.' },
]

function SettingsPage({ params }: { params?: Record<string, string> }) {
  const [tab, setTab] = useState<Tab>((params?.tab as Tab) || 'general')
  useEffect(() => {
    if (params?.tab) setTab(params.tab as Tab)
  }, [params?.tab])
  const current = TABS.find((t) => t.id === tab) ?? TABS[0]
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[920px] gap-8 px-8 pb-16">
          <nav className="sticky top-0 w-44 shrink-0 self-start pt-2" aria-label="Settings">
            <h1 className="mb-4 px-2 font-serif text-[26px] leading-tight tracking-tight text-foreground/90">Settings</h1>
            <div className="flex flex-col gap-px">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  aria-current={t.id === tab ? 'page' : undefined}
                  className={cn(
                    'flex h-8 items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&_svg]:size-4',
                    t.id === tab ? 'bg-accent text-foreground' : 'text-foreground/80 hover:bg-accent/60 [&_svg]:text-muted-foreground',
                  )}
                >
                  {t.icon}
                  {t.label}
                </button>
              ))}
            </div>
          </nav>
          <div className="min-w-0 flex-1 pt-[52px]">
            <p className="mb-6 text-[13px] text-muted-foreground">{current.about}</p>
            {tab === 'general' && <General />}
            {tab === 'appearance' && <Appearance />}
            {tab === 'agents' && <Agents />}
            {tab === 'service' && <Service />}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// General

const SHORTCUTS: [string, string][] = [
  ['Command palette', '⌘K'],
  ['New workspace', '⌘N'],
  ['New conversation in this workspace', '⌘T'],
  ['New terminal', '⇧⌘T'],
  ['Save the open file', '⌘S'],
  ['Show or hide the sidebar', '⌘B'],
  ['Show or hide the explorer', '⌘E'],
  ['Settings', '⌘,'],
  ['The sidebar’s first to ninth workspace', '⌘1 – ⌘9'],
]

function General() {
  const settings = useSettings()
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission))
  return (
    <>
      <Section title="Sending">
        <Card>
          <Row title="While an agent is running" hint="What Return does with your message: joins its turn, stops it first, or waits until it is done">
            <Segmented<SendBehavior>
              value={settings.sendBehavior}
              onChange={(sendBehavior) => updateSettings({ sendBehavior })}
              options={[
                { id: 'steer', label: 'Steer' },
                { id: 'interrupt', label: 'Interrupt' },
                { id: 'queue', label: 'Queue' },
              ]}
            />
          </Row>
        </Card>
      </Section>
      <Section title="Notifications">
        <Card>
          <Row
            title="Allowed by the system"
            hint={
              permission === 'granted'
                ? 'Notifications show'
                : permission === 'denied'
                  ? 'Turned off for Sophon in System Settings: nothing shows'
                  : permission === 'unsupported'
                    ? 'This build cannot show notifications'
                    : 'Not asked yet'
            }
          >
            {permission === 'default' ? (
              <Button size="sm" variant="outline" onClick={() => void Notification.requestPermission().then(setPermission)}>
                Allow
              </Button>
            ) : (
              <Dot tone={permission === 'granted' ? 'success' : 'muted'} />
            )}
          </Row>
          <Row title="Turn finished" hint="When an agent finishes its turn while you are elsewhere">
            <Switch checked={settings.notifyOnFinish} onCheckedChange={(notifyOnFinish) => updateSettings({ notifyOnFinish })} aria-label="Turn finished" />
          </Row>
          <Row title="Needs you" hint="When an agent waits for your approval, asks you something or stops on an error">
            <Switch
              checked={settings.notifyOnAttention}
              onCheckedChange={(notifyOnAttention) => updateSettings({ notifyOnAttention })}
              aria-label="Needs you"
            />
          </Row>
        </Card>
      </Section>
      <Section title="Keyboard" about="⌘K finds any of these, and everything else, by name.">
        <Card>
          {SHORTCUTS.map(([label, keys]) => (
            <div key={label} className="flex h-9 items-center px-4 text-[13px] [&+&]:border-t">
              <span className="flex-1 text-foreground/90">{label}</span>
              <Keys keys={keys} className="text-[12.5px]" />
            </div>
          ))}
        </Card>
      </Section>
    </>
  )
}

// ---------------------------------------------------------------------------
// Appearance

function Appearance() {
  const settings = useSettings()
  const themes: { id: Settings['appearance']; label: string; icon: ReactNode }[] = [
    { id: 'system', label: 'System', icon: <Monitor /> },
    { id: 'light', label: 'Light', icon: <Sun /> },
    { id: 'dark', label: 'Dark', icon: <Moon /> },
  ]
  return (
    <>
      <Section title="Theme">
        <div className="grid grid-cols-3 gap-3">
          {themes.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => updateSettings({ appearance: t.id })}
              aria-pressed={settings.appearance === t.id}
              className={cn(
                'group flex flex-col gap-2 rounded-xl border p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                settings.appearance === t.id ? 'border-primary/60 ring-1 ring-primary/40' : 'hover:border-foreground/20',
              )}
            >
              <ThemePreview mode={t.id} />
              <span className="flex items-center gap-1.5 px-1 pb-0.5 text-[12.5px] [&_svg]:size-3.5 [&_svg]:text-muted-foreground">
                {t.icon}
                {t.label}
                {settings.appearance === t.id && <Check className="ml-auto !text-primary" />}
              </span>
            </button>
          ))}
        </div>
      </Section>
      <Section title="Diffs">
        <Card>
          <Row title="Layout" hint="Changes side by side, or in one column">
            <Segmented
              value={settings.diffLayout}
              onChange={(diffLayout) => updateSettings({ diffLayout })}
              options={[
                { id: 'unified', label: 'Unified' },
                { id: 'split', label: 'Split' },
              ]}
            />
          </Row>
        </Card>
      </Section>
    </>
  )
}

/** A small picture of the window in a theme. */
function ThemePreview({ mode }: { mode: Settings['appearance'] }) {
  const pane = (dark: boolean) => (
    <div className={cn('flex h-full flex-1', dark ? 'bg-[#262624]' : 'bg-[#faf9f5]')}>
      <div className={cn('w-[30%] border-r', dark ? 'border-[#33322f] bg-[#1f1e1d]' : 'border-[#e6e3d9] bg-[#f3f1ea]')}>
        <div className={cn('mx-1.5 mt-2 h-1 rounded-full', dark ? 'bg-[#3a3a37]' : 'bg-[#e0ddd2]')} />
        <div className={cn('mx-1.5 mt-1 h-1 w-2/3 rounded-full', dark ? 'bg-[#3a3a37]' : 'bg-[#e0ddd2]')} />
      </div>
      <div className="flex flex-1 flex-col justify-end p-1.5">
        <div className={cn('h-3 rounded', dark ? 'bg-[#30302e]' : 'bg-white ring-1 ring-[#e6e3d9]')}>
          <div className="mt-1 ml-auto mr-1 size-1 rounded-full bg-[#c96442]" />
        </div>
      </div>
    </div>
  )
  return (
    <div className="flex h-16 overflow-hidden rounded-lg border">
      {mode === 'system' ? (
        <>
          {pane(false)}
          {pane(true)}
        </>
      ) : (
        pane(mode === 'dark')
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Agents

/** Built in: never removed. */
const BUILTIN = ['claude', 'codex', 'antigravity', 'copilot', 'opencode', 'pi', 'omp']
const SOPHON_MARK = 'Added by Sophon'

const entryOf = (config: Json | null, id: string): Json | undefined => {
  const e = configAt(config, `/providers/${id}`)
  return e && typeof e === 'object' ? (e as Json) : undefined
}
const familyOf = (config: Json | null, id: string): string => {
  const extendsId = entryOf(config, id)?.extends
  return typeof extendsId === 'string' ? extendsId : id
}
const enabledOf = (config: Json | null, p: Provider): boolean => {
  const on = entryOf(config, p.id)?.enabled
  return typeof on === 'boolean' ? on : p.enabled
}

/** The address a custom provider talks to, when it is an endpoint rather than another account. */
const endpointOf = (entry: Json | undefined): string | undefined => {
  const env = entry?.env as Json | undefined
  const url = env?.ANTHROPIC_BASE_URL ?? env?.OPENAI_BASE_URL
  return typeof url === 'string' ? url : undefined
}

type Standing = { label: string; tone: 'muted' | 'success' | 'warning' | 'danger'; faint?: boolean }

function standingOf(p: Provider, d: Diagnostic | undefined, on: boolean): Standing {
  if (!on) return { label: 'Disabled', tone: 'muted', faint: true }
  if (p.status === 'loading') return { label: 'Checking…', tone: 'muted', faint: true }
  if (!providerAvailable(p)) return { label: 'Unavailable', tone: 'danger' }
  const l = d?.login
  if (!l) return { label: 'Ready', tone: 'success' }
  if (l.status === 'authenticated') return { label: 'Authenticated', tone: 'success' }
  if (l.status === 'unknown') return { label: 'Installed · Sign-in not checked', tone: 'muted' }
  if (l.status === 'unauthenticated') return { label: 'Not authenticated', tone: 'warning' }
  if (!l.signedIn) return { label: 'Not signed in', tone: 'warning' }
  return { label: 'Ready', tone: 'success' }
}

function Agents() {
  const providers = useApp((s) => s.providers)
  const config = usePages((s) => s.config)
  const diagnostics = usePages((s) => s.diagnostics)
  const [open, setOpen] = useState<string | null>(null)
  const ids = useMemo(() => providers.map((p) => p.id).join(','), [providers])

  useEffect(() => {
    for (const id of ids.split(',').filter(Boolean)) {
      if (!usePages.getState().diagnostics[id]) void loadDiagnostic(id)
    }
  }, [ids])

  return (
    <Section
      title="Coding agents"
      about="Turned off, an agent is not offered for new conversations."
      actions={
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => refreshProviders(providers.map((p) => p.id))}>
          <RotateCw />
          Check again
        </Button>
      }
    >
      <Card>
        {providers.length === 0 && (
          <div className="flex h-24 items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
            <Spinner className="size-3.5" />
            Looking for Claude Code, Codex and the others on this computer…
          </div>
        )}
        {providers.map((p) => {
          const d = diagnostics[p.id]
          return (
            <ProviderRow
              key={p.id}
              provider={p}
              diagnostic={d === 'loading' ? undefined : d}
              loading={d === 'loading'}
              config={config}
              open={open === p.id}
              onToggle={() => setOpen(open === p.id ? null : p.id)}
            />
          )
        })}
      </Card>
    </Section>
  )
}

function ProviderMark({ family, label }: { family: string; label: string }) {
  const tones: Record<string, string> = {
    claude: 'bg-primary/12 text-primary',
    codex: 'bg-foreground/85 text-background',
    antigravity: 'bg-[#4285f4]/15 text-[#3b74d9]',
    gemini: 'bg-[#4285f4]/15 text-[#3b74d9]',
  }
  return (
    <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-lg text-[12px] font-semibold', tones[family] ?? 'bg-muted text-muted-foreground')}>
      {label.charAt(0).toUpperCase()}
    </span>
  )
}

function ProviderRow({
  provider: p,
  diagnostic: d,
  loading,
  config,
  open,
  onToggle,
}: {
  provider: Provider
  diagnostic?: Diagnostic
  loading: boolean
  config: Json | null
  open: boolean
  onToggle: () => void
}) {
  const on = enabledOf(config, p)
  const family = familyOf(config, p.id)
  const entry = entryOf(config, p.id)
  const custom = !!entry?.extends
  const removable = custom && !BUILTIN.includes(p.id) && entry?.description === SOPHON_MARK
  const standing = standingOf(p, d, on)
  const [removing, setRemoving] = useState(false)

  const summary = [standing.label]
  if (standing.tone === 'danger') summary.splice(0, 1, `Unavailable · ${p.error ?? d?.error ?? 'Not installed, or not found on the service’s PATH'}`)
  else {
    if (d?.login?.signedIn) summary.push([methodLabel(d.login.method) ?? 'Signed in', d.login.email, d.login.plan].filter(Boolean).join(' · '))
    if (p.models.length) summary.push(`${p.models.length} ${p.models.length === 1 ? 'model' : 'models'}`)
  }

  return (
    <div className={cn('border-t first:border-t-0', open && 'bg-muted/30')}>
      <div className="flex items-center gap-3 px-4 py-3">
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none">
          <ProviderMark family={family} label={p.label} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-[13px] font-medium">
              <span className="truncate">{p.label}</span>
              {d?.version && <span className="font-mono text-[11.5px] font-normal text-muted-foreground">{d.version}</span>}
              {custom && <Badge>{endpointOf(entry) ? 'Custom endpoint' : 'Another account'}</Badge>}
              {loading && <Spinner className="size-3" />}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <Dot tone={standing.tone} className={cn('size-1.5', standing.faint && 'opacity-60')} />
              <span className={cn('line-clamp-2', standing.tone === 'danger' && 'text-destructive')}>{summary.join(' · ')}</span>
            </span>
          </span>
          <ChevronRight className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        </button>
        <Switch
          checked={on}
          onCheckedChange={(next) => void patchConfig({ providers: { [p.id]: { enabled: next } } }, 'Could not change the agent')}
          aria-label={`${p.label} on`}
        />
      </div>
      {open && (
        <div className="flex flex-col gap-2.5 pr-4 pb-4 pl-14 text-[12.5px]">
          <Field label="Account">
            <SignInBlock provider={p} diagnostic={d} config={config} family={family} />
          </Field>
          {d?.path && <Field label="Executable" mono value={d.path} />}
          {d?.files && <Field label="Config folder" mono value={d.files} />}
          {d?.endpoint && d.endpoint !== 'its own' && <Field label="Endpoint" mono value={d.endpoint} />}
          {p.models.length > 0 && (
            <Field label="Models">
              <span className="text-foreground/85">{p.models.map((m) => m.label).join(', ')}</span>
            </Field>
          )}
          {removable && (
            <div className="pt-1">
              <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setRemoving(true)}>
                <Trash2 />
                Remove
              </Button>
              <Confirm
                open={removing}
                onOpenChange={setRemoving}
                title={`Remove ${p.label}?`}
                about="Its conversations stay; new ones cannot use it. Its sign-in and files on this computer are left as they are."
                confirm="Remove"
                onConfirm={() => void patchConfig({ removeProviders: [p.id] }, 'Could not remove the agent')}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Field({ label, value, mono, children }: { label: string; value?: string; mono?: boolean; children?: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-24 shrink-0 pt-px text-muted-foreground">{label}</span>
      <div className={cn('selectable min-w-0 flex-1 break-words', mono && 'font-mono text-[11.5px] text-foreground/85')}>{children ?? value}</div>
    </div>
  )
}

/** Signed in: with what. Not: the way it signs in, from here (Codex, Antigravity) or in Terminal (Claude Code). */
function SignInBlock({ provider: p, diagnostic: d, config, family }: { provider: Provider; diagnostic?: Diagnostic; config: Json | null; family: string }) {
  const signing = usePages((s) => s.signIns[p.id])
  const [reply, setReply] = useState('')
  const env = configAt(config, `/providers/${p.id}/env`) as Json | undefined
  const viaEndpoint = !!(env?.ANTHROPIC_BASE_URL || env?.OPENAI_BASE_URL)
  if (viaEndpoint) return <span className="text-foreground/85">An API endpoint’s key: no sign-in</span>

  if (signing) {
    if (signing.step === 'done')
      return (
        <span className="flex items-center gap-1.5 text-success">
          <Check className="size-3.5" />
          Signed in
        </span>
      )
    if (signing.step === 'failed')
      return (
        <div className="flex flex-col gap-2">
          <span className="text-destructive">{signing.error}</span>
          <div>
            <Button size="sm" variant="outline" onClick={() => void signIn(p.id)}>
              Try again
            </Button>
          </div>
        </div>
      )
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Spinner className="size-3.5" />
          <span className="text-foreground/85">
            {signing.step === 'starting'
              ? 'Opening the sign-in…'
              : signing.step === 'verifying'
                ? 'Verifying the sign-in and loading models…'
                : 'Finish signing in in your browser'}
          </span>
          {signing.step === 'open' && (
            <Button size="sm" variant="outline" onClick={() => void window.sophon.openExternal(signing.url)}>
              <ExternalLink />
              Open the page again
            </Button>
          )}
          <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => cancelSignIn(p.id)}>
            Cancel
          </Button>
        </div>
        {signing.step === 'open' && signing.code && (
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">Code</span>
            <span className="selectable rounded bg-muted px-2 py-0.5 font-mono text-[13px] tracking-widest">{signing.code}</span>
          </div>
        )}
        {signing.step === 'open' && signing.paste && (
          <form
            className="flex max-w-md gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (reply.trim()) void sendSignInReply(p.id, reply.trim())
            }}
          >
            <Input value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Paste the code, or the page’s address" />
            <Button type="submit" variant="secondary" disabled={!reply.trim()}>
              Send
            </Button>
          </form>
        )}
      </div>
    )
  }

  const l = d?.login
  if (l?.signedIn) {
    const canSignOut = family === 'antigravity' && !!l.method?.startsWith('oauth')
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground/85">{[methodLabel(l.method) ?? 'Signed in', l.email, l.plan].filter(Boolean).join(' · ')}</span>
        {canSignOut && (
          <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void signOut(p.id)}>
            <LogOut />
            Sign out
          </Button>
        )}
      </div>
    )
  }
  if (!l) return <span className="text-muted-foreground">{d ? 'Not reported' : 'Checking…'}</span>

  if (family === 'codex' || family === 'antigravity')
    return (
      <Button variant="ghost" size="sm" onClick={() => void signIn(p.id)}>
        {family === 'codex' ? 'Continue with ChatGPT' : 'Continue with Google'}
      </Button>
    )
  if (family === 'claude' && d?.path) return <CommandBox command={`'${d.path.replace(/'/g, '')}' auth login`} />
  return <span className="text-muted-foreground">Not signed in</span>
}

function CommandBox({ command }: { command: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground">Sign in by running this in Terminal:</span>
      <div className="flex max-w-lg items-center gap-2 rounded-md border bg-background py-1 pr-1 pl-2.5">
        <code className="selectable min-w-0 flex-1 truncate font-mono text-[11.5px]">{command}</code>
        <Button variant="ghost"
          size="icon-xs"
          title="Copy"
          className="text-muted-foreground"
          onClick={() => void navigator.clipboard.writeText(command).then(() => notify('Command copied'))}
        >
          <Copy className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Service

/** The host settings the service has switches for. One its config lacks belongs to a newer service. */
const FLAGS: { title: string; hint: string; pointer: string; fallback: boolean }[] = [
  { title: 'Inject Sophon tools', hint: 'Agents can open terminals, start agents and more through MCP', pointer: '/mcp/injectIntoAgents', fallback: true },
  { title: 'Archive after merge', hint: 'Archive a workspace once its branch is merged', pointer: '/autoArchiveAfterMerge', fallback: false },
  { title: 'Free idle agents', hint: 'Stop idle agent runtimes to save memory; they resume on demand', pointer: '/idleRuntimeCleanup', fallback: false },
  { title: 'Resume on startup', hint: 'Pick up running agents when the service restarts', pointer: '/resumeOnStartup', fallback: false },
  { title: 'Usage reports', hint: 'Collect token and cost usage per provider', pointer: '/usage/enabled', fallback: false },
  { title: 'Remote relay', hint: 'Reach this host from your phone through the encrypted relay', pointer: '/relay/enabled', fallback: true },
]

function Service() {
  const conn = useApp((s) => s.conn)
  const config = usePages((s) => s.config)
  const configError = usePages((s) => s.configError)
  const [prompt, setPrompt] = useState('')
  const [restarting, setRestarting] = useState(false)
  const [updating, setUpdating] = useState(false)
  const savedPrompt = typeof config?.appendSystemPrompt === 'string' ? config.appendSystemPrompt : ''
  useEffect(() => setPrompt(savedPrompt), [savedPrompt])

  const update = async () => {
    setUpdating(true)
    try {
      const p = await client.request('daemon.update.request', {}, 120_000)
      const said = [p.message, p.status, p.phase].find((x) => typeof x === 'string') as string | undefined
      notify(said === 'restarting' ? 'The service is updating; Sophon reconnects on its own' : `Service update: ${said ?? 'done'}`)
    } catch (error) {
      failed('Update failed')(error)
    } finally {
      setUpdating(false)
    }
  }
  const restart = () => {
    client
      .request('restart_server_request', { reason: 'Restarted from Sophon' })
      .then(() => notify('The service is restarting; Sophon reconnects on its own'))
      .catch(failed('Could not restart the service'))
  }

  return (
    <>
      <Section title="This computer">
        <Card>
          <Row
            title={conn.status === 'open' ? conn.hostname : conn.status === 'connecting' ? 'Connecting…' : 'Offline'}
            hint={conn.status === 'closed' ? conn.error : 'The Sophon service runs the agents and keeps their conversations'}
          >
            <Dot tone={conn.status === 'open' ? 'success' : conn.status === 'connecting' ? 'warning' : 'danger'} />
          </Row>
          <Row title="Service version" hint="The Sophon service this app talks to">
            <span className="selectable font-mono text-[12.5px] text-muted-foreground">{conn.status === 'open' && conn.version ? conn.version : '—'}</span>
          </Row>
          <Row title="Update service" hint="Takes the newest service release; Sophon reconnects on its own">
            <Button size="sm" variant="outline" disabled={conn.status !== 'open' || updating} onClick={() => void update()}>
              {updating ? <Spinner className="size-3.5" /> : <RotateCw />}
              Update
            </Button>
          </Row>
          <Row title="Restart service" hint="Stops and starts it again. Running turns are interrupted">
            <Button size="sm" variant="outline" disabled={conn.status !== 'open'} onClick={() => setRestarting(true)}>
              Restart…
            </Button>
          </Row>
        </Card>
        <Confirm
          open={restarting}
          onOpenChange={setRestarting}
          title="Restart the service?"
          about="Agents working now are stopped mid-turn. Sophon reconnects once it is back."
          confirm="Restart"
          onConfirm={restart}
        />
      </Section>

      <Section title="Host behavior" about="How every agent on this computer behaves.">
        {configError && !config && <ErrorLine message={`Could not read the service’s settings: ${configError}`} onRetry={() => void loadConfig()} />}
        {!config && !configError && (
          <Card className="flex h-32 items-center justify-center">
            <Spinner />
          </Card>
        )}
        {config && (
          <Card>
            {FLAGS.map((f) => {
              const value = configAt(config, f.pointer)
              const supported = value !== undefined
              return (
                <Row key={f.pointer} title={f.title} hint={supported ? f.hint : `${f.hint} · Needs a newer service on this host`}>
                  <Switch
                    disabled={!supported}
                    checked={supported ? (typeof value === 'boolean' ? value : f.fallback) : false}
                    onCheckedChange={(on) => void setConfig(f.pointer, on)}
                    aria-label={f.title}
                  />
                </Row>
              )
            })}
            <div className="flex flex-col gap-2 border-t px-4 py-3.5">
              <div>
                <div className="text-[13px]">Extra system prompt</div>
                <div className="mt-0.5 text-[12px] text-muted-foreground">Appended to every agent’s instructions</div>
              </div>
              <Textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="e.g. Answer in Chinese. Run the tests before you finish"
                className="min-h-24"
              />
              <div className="flex items-center justify-end gap-2">
                {prompt !== savedPrompt && <span className="mr-auto text-[11.5px] text-muted-foreground">Not saved yet</span>}
                {prompt !== savedPrompt && (
                  <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setPrompt(savedPrompt)}>
                    Discard
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={prompt === savedPrompt}
                  onClick={() => void setConfig('/appendSystemPrompt', prompt).then((ok) => ok && notify('Saved'))}
                >
                  Save prompt
                </Button>
              </div>
            </div>
          </Card>
        )}
      </Section>
    </>
  )
}

// ---------------------------------------------------------------------------

export const openSettings = (tab?: Tab): void => showPage('settings', tab ? { tab } : undefined)

registerPage({ id: 'settings', label: 'Settings', icon: <SlidersHorizontal />, component: SettingsPage })
registerCommands([
  { id: 'settings.open', label: 'Settings', group: 'Go to', shortcut: '⌘,', keywords: ['preferences', 'options'], run: () => openSettings() },
  { id: 'settings.agents', label: 'Coding agents', group: 'Settings', keywords: ['providers', 'claude', 'codex', 'sign in', 'login'], run: () => openSettings('agents') },
  { id: 'settings.service', label: 'Service and host behavior', group: 'Settings', keywords: ['daemon', 'restart', 'update', 'system prompt'], run: () => openSettings('service') },
  { id: 'settings.appearance', label: 'Appearance', group: 'Settings', keywords: ['theme', 'dark', 'light'], run: () => openSettings('appearance') },
  { id: 'settings.keyboard', label: 'Keyboard shortcuts', group: 'Settings', keywords: ['keys', 'hotkeys'], run: () => openSettings('general') },
])
