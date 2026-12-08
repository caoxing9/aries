// Integrations and plugins, a page each. An integration is a service Aries
// is connected to: its card says how it stands and takes it the steps to
// connected (what it asks to be told, its sign-in), and names what it watches
// for. A plugin is what someone made of integrations to hand on: its card
// says which it counts on and the automations it brings. One more of either
// is installed at the foot of its page: from a git address, a folder,
// settings someone sent, or a file someone handed on (read and shown before
// any of it is installed). Each can be saved as a file to hand on.
//
// The dialogs: removing one, saving one as a file, adding a file someone
// handed on, and picking some of a parameter's choices (exported for the
// automation editor too).

import {
  CalendarClock,
  Check,
  ChevronRight,
  Copy,
  Download,
  File,
  Layers,
  ListFilter,
  Plus,
  RotateCw,
  Server,
  Settings,
  Sparkles,
  Trash2,
  Upload,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { t, tf } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, notify, onConnected, showPage, useApp } from '@/store/app'
import {
  awayOf,
  type HandedFile,
  handedFileOf,
  type Plugin,
  type PluginChoice,
  type PluginParam,
  pluginNeeds,
  pluginOf,
  pluginStanding,
} from './records'
import { Input, Spinner, Switch } from '@/components/blocks'
import { SectionCard, TitledPage, SectionLabel, type Tone, ToneBadge, toneText } from './frame'

type Json = Record<string, unknown>
type Kind = Plugin['kind']

interface PluginsState {
  list: Plugin[] | null
  away: { id: string; name: string; kind: Kind }[]
  error?: string
  /** Those whose setup is underway. */
  busy: Record<string, boolean>
  /** Why the last setup of each failed. */
  setupFailed: Record<string, string>
  /** Those whose settings are open on the page. */
  open: Record<string, boolean>
  /** The one being added (`add`), updated or the like, by id. */
  working: Record<string, boolean>
}

export const usePlugins = create<PluginsState>(() => ({
  list: null,
  away: [],
  busy: {},
  setupFailed: {},
  open: {},
  working: {},
}))

/** The automation a file someone handed on came with: the automations page opens it, filled in, for its project to be picked. */
export const useHandedAutomation = create<{ automation: Json | null }>(() => ({ automation: null }))
export const takeHandedAutomation = (): Json | null => {
  const a = useHandedAutomation.getState().automation
  useHandedAutomation.setState({ automation: null })
  return a
}

/** A file someone handed on, read and waiting for an answer. */
const useTakeIn = create<{ file: HandedFile | null }>(() => ({ file: null }))

/** Every answer about plugins says which are installed now, and may carry a file made, a file read or a file installed. */
function take(payload: Json): void {
  if (Array.isArray(payload.plugins)) {
    usePlugins.setState({
      list: payload.plugins.map(pluginOf).filter((p): p is Plugin => !!p),
      away: awayOf(payload),
      error: undefined,
    })
  }
  if (typeof payload.config === 'string') {
    void navigator.clipboard
      .writeText(payload.config)
      .then(() => notify(t('Copied. Whoever gets it pastes it under Integrations; it has the secrets in it')))
  }
  if (typeof payload.fileName === 'string' && typeof payload.archive === 'string') {
    const name = payload.fileName
    try {
      const bytes = Uint8Array.from(atob(payload.archive), (c) => c.charCodeAt(0))
      void window.aries.saveDownload(name, bytes).then(
        (path) => path && notify(tf('Saved “{}”', path.split('/').pop() ?? name)),
        (e: Error) => notify(tf('Could not download “{}”: {}', name, e.message), 'error'),
      )
    } catch {
      notify(t('Could not make the file'), 'error')
    }
  } else {
    const file = handedFileOf(payload)
    if (file) useTakeIn.setState({ file })
  }
  const installed = payload.installed as Json | undefined
  if (installed && typeof installed === 'object') {
    const root = typeof installed.root === 'string' ? installed.root : ''
    const name = usePlugins.getState().list?.find((p) => p.id === root)?.name ?? root
    notify(tf('Added “{}”', name))
    const automation = installed.automation
    if (automation && typeof automation === 'object' && !Array.isArray(automation)) {
      useHandedAutomation.setState({ automation: automation as Json })
      showPage('schedules')
    }
  }
}

/** A plugin request; the list as it is afterwards. A git one may take as long as the network does. */
async function ask(type: string, body: Json, error: string, timeout = 120_000): Promise<boolean> {
  try {
    take(await client.request(type, body, timeout))
    return true
  } catch (e) {
    failed(error)(e)
    return false
  }
}

async function working<T>(id: string, run: () => Promise<T>): Promise<T> {
  usePlugins.setState((s) => ({ working: { ...s.working, [id]: true } }))
  try {
    return await run()
  } finally {
    usePlugins.setState((s) => {
      const { [id]: _gone, ...rest } = s.working
      return { working: rest }
    })
  }
}

export async function loadPlugins(): Promise<void> {
  try {
    take(await client.request('plugin/list'))
  } catch (error) {
    usePlugins.setState({ error: (error as Error).message })
  }
}

onConnected(() => {
  const view = useApp.getState().view
  if (usePlugins.getState().list || (view.kind === 'page' && (view.page === 'plugins' || view.page === 'integrations')))
    void loadPlugins()
})

const setParams = (id: string, values: Record<string, string>) =>
  ask('plugin/set', { pluginId: id, values }, t("Could not save the plugin's settings"))

/** Runs the plugin's setup on the host: its browser opens there. */
async function setUp(id: string): Promise<void> {
  usePlugins.setState((s) => {
    const { [id]: _f, ...rest } = s.setupFailed
    return { busy: { ...s.busy, [id]: true }, setupFailed: rest }
  })
  try {
    take(await client.request('plugin/setup', { pluginId: id }, 910_000))
  } catch (error) {
    usePlugins.setState((s) => ({ setupFailed: { ...s.setupFailed, [id]: (error as Error).message } }))
  } finally {
    usePlugins.setState((s) => {
      const { [id]: _b, ...rest } = s.busy
      return { busy: rest }
    })
  }
}

/** What was typed where one is added: a line of settings someone handed on, else where to install one from. */
async function addOrImport(typed: string): Promise<boolean> {
  const text = typed.trim()
  if (!text) return false
  return working('add', () =>
    text.includes('aries-integration:')
      ? ask('plugin/import', { config: text }, t("Could not take in the integration's settings"))
      : ask('plugin/add', { source: text }, t('Could not install the plugin'), 300_000),
  )
}

/** A file someone handed on, chosen on this device: read by the service and shown before any of it is installed. */
function readHandedFile(file: globalThis.File | undefined): void {
  if (!file) return
  if (file.size > 8 * 1024 * 1024) {
    notify(t("That file is too large to be one of Aries's"), 'error')
    return
  }
  void file.arrayBuffer().then((buffer) => {
    let binary = ''
    const bytes = new Uint8Array(buffer)
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    void ask('plugin/unpack', { archive: btoa(binary) }, t('Could not read the file'))
  })
}

// ---------------------------------------------------------------------------

/** How it stands, as its card says first: the words and their tone. */
function standing(p: Plugin): { label: string; tone: Tone } {
  const s = pluginStanding(p)
  return { label: t(s.label), tone: s.tone }
}

/** What a card is marked with: its picture, else its first letter on its colour, else the sign of its kind. */
function Mark({ plugin }: { plugin: Plugin }) {
  const tile = 'flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-foreground/10'
  if (plugin.icon) return <img src={plugin.icon} alt="" className={cn(tile, 'object-cover')} />
  if (/^#[0-9a-f]{6}$/i.test(plugin.color) && plugin.name)
    return (
      <span className={cn(tile, 'text-[16px] font-semibold text-white')} style={{ background: plugin.color }}>
        {plugin.name.charAt(0).toUpperCase()}
      </span>
    )
  return (
    <span className={cn(tile, 'bg-primary/10 text-primary')}>
      {plugin.kind === 'plugin' ? <Layers className="size-[18px]" /> : <Zap className="size-[18px]" />}
    </span>
  )
}

const truthy = (v: string) => ['yes', 'true', '1', 'on'].includes(v)
const pickedOf = (v: string) =>
  v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)

/** A chip of a value picked, pressed to take it away. */
function Chip({ value, onRemove }: { value: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={t('Remove')}
      className="flex h-7 items-center gap-1.5 rounded-full bg-foreground/[0.06] px-3 font-mono text-[12px] hover:bg-foreground/10"
    >
      {value}
      <X className="size-3 text-muted-foreground" />
    </button>
  )
}

/**
 * The fields of a plugin's own parameters, each asked for as its kind: a
 * switch and some of a list keep themselves; what was typed is kept when
 * asked (Save). A secret left empty stays as it is.
 */
function ParamFields({ plugin }: { plugin: Plugin }) {
  const typedParams = plugin.params.filter((p) => p.kind !== 'switch' && p.kind !== 'multi')
  const initial = () => Object.fromEntries(typedParams.map((p) => [p.name, p.secret ? '' : p.value]))
  const [values, setValues] = useState<Record<string, string>>(initial)
  const said = JSON.stringify(plugin.params)
  // The fields follow what the service says.
  useEffect(() => setValues(initial()), [said])
  const [choosing, setChoosing] = useState<PluginParam | null>(null)
  const save = () => {
    const out: Record<string, string> = {}
    for (const p of typedParams) {
      const v = (values[p.name] ?? '').trim()
      if (!p.secret || v) out[p.name] = v
    }
    void setParams(plugin.id, out)
  }
  return (
    <div className="flex flex-col gap-4">
      {plugin.params.map((p) => {
        const hint = p.hint ? <div className="text-[12px] text-muted-foreground">{p.hint}</div> : null
        if (p.kind === 'switch')
          return (
            <div key={p.name} className="flex items-center gap-3">
              <div className="flex flex-1 flex-col gap-0.5">
                <div className="text-[12px]">{p.label}</div>
                {hint}
              </div>
              <Switch
                checked={truthy(p.value)}
                onCheckedChange={(on) => void setParams(plugin.id, { [p.name]: on ? 'yes' : 'no' })}
                aria-label={p.label}
              />
            </div>
          )
        if (p.kind === 'multi') {
          const picked = pickedOf(p.value)
          return (
            <div key={p.name} className="flex flex-col gap-1.5">
              <div className="text-[12px]">{p.label}</div>
              {hint}
              <div className="flex flex-wrap items-center gap-2">
                {picked.map((one) => (
                  <Chip
                    key={one}
                    value={one}
                    onRemove={() => void setParams(plugin.id, { [p.name]: picked.filter((x) => x !== one).join(',') })}
                  />
                ))}
                {picked.length === 0 && (
                  <span className="text-[12px] text-muted-foreground">
                    {p.optional ? t('Any') : t('None picked yet')}
                  </span>
                )}
                <Button size="sm" variant="outline" onClick={() => setChoosing(p)}>
                  <ListFilter />
                  {t('Choose…')}
                </Button>
              </div>
            </div>
          )
        }
        const placeholder =
          p.secret && p.filled
            ? t('Filled in. Type a new one to replace it')
            : p.optional
              ? t('Optional')
              : t('Not filled in yet')
        return (
          <label key={p.name} className="flex flex-col gap-1.5">
            <div className="text-[12px]">{p.label}</div>
            {hint}
            <Input
              type={p.secret ? 'password' : 'text'}
              value={values[p.name] ?? ''}
              onChange={(e) => setValues((s) => ({ ...s, [p.name]: e.target.value }))}
              placeholder={placeholder}
              autoComplete="off"
              className="h-[34px] text-[12px]"
            />
          </label>
        )
      })}
      {typedParams.length > 0 && (
        <div>
          <Button size="sm" variant="outline" onClick={save}>
            {t('Save')}
          </Button>
        </div>
      )}
      {choosing && (
        <PluginChoicesDialog
          plugin={plugin.id}
          param={choosing}
          onClose={() => setChoosing(null)}
          onDone={(value) => void setParams(plugin.id, { [choosing.name]: value })}
        />
      )}
    </div>
  )
}

/** A step of a card: its number (a check once done), what the step is, how it stands, what there is to press. */
function Step({
  number,
  done,
  title,
  status,
  action,
}: {
  number: string
  done: boolean
  title: string
  status: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="flex min-h-8 items-center gap-3">
      {done ? (
        <span className="flex size-5 items-center justify-center rounded-full bg-success/15 text-success">
          <Check className="size-3" />
        </span>
      ) : (
        <span className="flex size-5 items-center justify-center rounded-full bg-foreground/[0.08] text-[11px] font-medium text-muted-foreground">
          {number}
        </span>
      )}
      <span className="w-[72px] text-[12px] font-medium">{title}</span>
      <div className="min-w-0 flex-1">{status}</div>
      {action}
    </div>
  )
}

function Small({ children, tone = 'muted', className }: { children: ReactNode; tone?: Tone; className?: string }) {
  return <div className={cn('text-[12px]', toneText(tone), className)}>{children}</div>
}

function PluginCard({ plugin, onHandOn, onRemove }: { plugin: Plugin; onHandOn: () => void; onRemove: () => void }) {
  const all = usePlugins((s) => s.list) ?? []
  const open = usePlugins((s) => !!s.open[plugin.id])
  const busy = usePlugins((s) => !!s.busy[plugin.id])
  const setupError = usePlugins((s) => s.setupFailed[plugin.id])
  const updating = usePlugins((s) => !!s.working[plugin.id])
  const { label, tone } = standing(plugin)
  const isPlugin = plugin.kind === 'plugin'

  const head = (
    <div className="flex flex-col gap-2 p-4">
      <div className="flex items-center gap-3">
        <Mark plugin={plugin} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="text-[14px] font-medium">{plugin.name}</span>
          {plugin.version && <span className="text-[12px] text-muted-foreground">v{plugin.version}</span>}
          <ToneBadge tone={tone}>{label}</ToneBadge>
        </div>
        {plugin.git && (
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('Update')}
            aria-label={t('Update')}
            className="text-muted-foreground"
            disabled={updating}
            onClick={() =>
              void working(plugin.id, () =>
                ask('plugin/update', { pluginId: plugin.id }, t('Could not update the plugin')),
              )
            }
          >
            {updating ? <Spinner className="size-4" /> : <RotateCw />}
          </Button>
        )}
        {/* All of it as a file, to hand on. One a plugin brought goes in that plugin's file. */}
        {!plugin.error && !plugin.from && (
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('Save as a file to share')}
            aria-label={t('Save as a file to share')}
            className="text-muted-foreground"
            onClick={onHandOn}
          >
            <Upload />
          </Button>
        )}
        <Switch
          checked={plugin.enabled}
          onCheckedChange={(enabled) =>
            void ask('plugin/enable', { pluginId: plugin.id, enabled }, t('Could not turn the integration on or off'))
          }
          aria-label={tf('{} on', plugin.name)}
          title={t('Turned on')}
        />
        {!plugin.from && (
          <Button
            variant="ghost"
            size="icon-sm"
            title={isPlugin ? t('Remove plugin') : t('Remove integration')}
            aria-label={isPlugin ? t('Remove plugin') : t('Remove integration')}
            className="-mr-1.5 text-muted-foreground"
            onClick={onRemove}
          >
            <Trash2 />
          </Button>
        )}
      </div>
      {plugin.description && <Small>{plugin.description}</Small>}
      {plugin.error && (
        <Small tone="danger" className="selectable">
          {plugin.error}
        </Small>
      )}
      {!plugin.error && plugin.from && (
        <Small>
          {tf(
            'Came with the plugin “{}”: it stays while that does',
            all.find((p) => p.id === plugin.from)?.name ?? plugin.from,
          )}
        </Small>
      )}
      {!plugin.error && !plugin.enabled && (
        <Small>
          {isPlugin
            ? t('Automations made from it do nothing, until it is turned on again')
            : t('Its triggers start nothing and nothing can send through it, until it is turned on again')}
        </Small>
      )}
      {!plugin.error && plugin.enabled && !plugin.setup && plugin.account && <Small>{plugin.account}</Small>}
      {!plugin.error &&
        plugin.enabled &&
        plugin.requires.map((need) => {
          const [words, needTone]: [string, Tone] = need.ready
            ? [tf('Uses {}: ready', need.name), 'muted']
            : need.installed
              ? [tf('Uses {}: set that integration up first', need.name), 'warning']
              : [tf('Uses {}: not installed, so that part is skipped', need.name), 'warning']
          return (
            <button
              key={need.id}
              type="button"
              onClick={() => showPage('integrations')}
              aria-label={t('Open Integrations')}
              className="-mx-1.5 flex items-center gap-1 self-start rounded-lg px-1.5 py-0.5 hover:bg-accent"
            >
              <Small tone={needTone}>{words}</Small>
              <ChevronRight className="size-3 text-muted-foreground/60" />
            </button>
          )
        })}
    </div>
  )
  if (plugin.error || !plugin.enabled) return <SectionCard>{head}</SectionCard>

  const needs = pluginNeeds(plugin)
  const configured = needs.length === 0
  const shownOpen = !configured || open
  const signed = !plugin.setup || !!plugin.account
  const offered = isPlugin
    ? plugin.automations.map((a) => a.name).filter(Boolean)
    : plugin.triggers.map((x) => x.label).filter(Boolean)
  const steps: ReactNode[] = []
  if (plugin.params.length) {
    steps.push(
      <Step
        key="settings"
        number="1"
        done={configured}
        title={t('Settings')}
        status={
          <Small tone={configured ? 'muted' : 'warning'}>
            {configured ? t('Filled in') : `${t('To fill in: ')}${needs.join(', ')}`}
          </Small>
        }
        action={
          configured && (
            <Button
              size="sm"
              variant="ghost"
              className="-mr-2.5"
              onClick={() => usePlugins.setState((s) => ({ open: { ...s.open, [plugin.id]: !open } }))}
            >
              {open ? t('Close') : t('Change')}
            </Button>
          )
        }
      />,
    )
    if (shownOpen)
      steps.push(
        <div key="fields" className="pl-8">
          <ParamFields plugin={plugin} />
        </div>,
      )
  }
  if (plugin.setup)
    steps.push(
      <Step
        key="setup"
        number="2"
        done={signed}
        title={t('Sign-in')}
        status={
          busy ? (
            <Small>{t('Finish it in the browser that opened on that computer…')}</Small>
          ) : setupError ? (
            <Small tone="danger">{setupError}</Small>
          ) : plugin.account ? (
            <Small>{plugin.account}</Small>
          ) : (
            <Small tone="warning">{t('Not set up yet')}</Small>
          )
        }
        action={
          <Button
            size="sm"
            variant={signed || !configured ? 'ghost' : 'default'}
            disabled={!configured || busy}
            onClick={() => void setUp(plugin.id)}
          >
            {plugin.account ? t('Again') : plugin.setupLabel || t('Set up')}
          </Button>
        }
      />,
    )
  if (plugin.skills.length)
    steps.push(
      <div key="skills" className="flex flex-col gap-1">
        <Small>{t('Skills it brings: ')}</Small>
        {plugin.skills.map((k) => (
          <div key={k.name} className="flex items-start gap-2">
            <Sparkles className="mt-0.5 size-3.5 text-muted-foreground/60" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-mono text-[12px]">{k.name}</span>
              {k.description && <Small className="line-clamp-2">{k.description}</Small>}
            </div>
          </div>
        ))}
      </div>,
    )
  if (plugin.mcp.length)
    steps.push(
      <div key="mcp" className="flex items-start gap-2">
        <Server className="mt-0.5 size-3.5 text-muted-foreground/60" />
        <Small className="flex-1">{`${t('MCP servers it brings: ')}${plugin.mcp.join(', ')}`}</Small>
      </div>,
    )
  if (offered.length)
    steps.push(
      <div key="offered" className="flex items-center gap-3">
        <Small className="flex-1">{`${isPlugin ? t('Automations it brings: ') : t('Triggers it brings: ')}${offered.join(', ')}`}</Small>
        <Button size="sm" variant="outline" onClick={() => showPage('schedules')}>
          <Plus />
          {t('New automation')}
        </Button>
      </div>,
    )
  return (
    <SectionCard>
      {head}
      {steps.length > 0 && <div className="flex flex-col gap-3 border-t p-4">{steps}</div>}
    </SectionCard>
  )
}

// ---------------------------------------------------------------------------
// The dialogs

/** A dialog: its title over a column as wide as it says. */
function Sheet({
  title,
  width = 420,
  onClose,
  children,
}: {
  title: ReactNode
  width?: number
  onClose: () => void
  children: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-h-[90vh] flex-col gap-4 sm:max-w-none"
        style={{ width: `min(${width + 48}px, calc(100vw - 48px))` }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function Actions({ onCancel, children }: { onCancel: () => void; children: ReactNode }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="secondary" onClick={onCancel}>
        {t('Cancel')}
      </Button>
      {children}
    </div>
  )
}

function RemoveDialog({ plugin, onClose }: { plugin: Plugin; onClose: () => void }) {
  return (
    <Sheet title={plugin.kind === 'plugin' ? t('Remove plugin') : t('Remove integration')} onClose={onClose}>
      <p className="text-[14px] leading-5 text-muted-foreground">
        {tf('“{}” goes, and its sign-in and settings with it. To only stop it for now, turn it off', plugin.name)}
      </p>
      <Actions onCancel={onClose}>
        <Button
          variant="destructive"
          onClick={() => {
            onClose()
            void ask('plugin/remove', { pluginId: plugin.id }, t('Could not remove the plugin'))
          }}
        >
          <Trash2 />
          {t('Remove')}
        </Button>
      </Actions>
    </Sheet>
  )
}

/** A line of a dialog to tick or not: what it is, and a word more. */
function TickedRow({
  on,
  onPress,
  label,
  more,
  disabled,
}: {
  on: boolean
  onPress: () => void
  label: string
  more?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPress}
      aria-label={label}
      aria-pressed={on}
      className="flex items-start gap-3 rounded-lg px-2 py-2 text-left hover:bg-accent disabled:opacity-50"
    >
      <span
        className={cn(
          'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border',
          on ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
        )}
      >
        {on && <Check className="size-3" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[12px]">{label}</span>
        {more && <span className="text-[12px] text-muted-foreground">{more}</span>}
      </span>
    </button>
  )
}

/** A list's separator in the active language. */
const listSep = (): string => (t('Settings') === 'Settings' ? ', ' : '、')

/** An integration or a plugin as a file to hand on: what goes in it is said, and chosen, before it is made. */
function HandOnDialog({ plugin, onClose }: { plugin: Plugin; onClose: () => void }) {
  const all = usePlugins((s) => s.list) ?? []
  const [made, setMade] = useState<{ id: string; name: string }[]>([])
  useEffect(() => {
    client.request('schedule/list').then(
      (payload) => {
        const list = Array.isArray(payload.schedules) ? (payload.schedules as Json[]) : []
        setMade(
          list
            .filter((s) => s.plugin === plugin.id || s.integration === plugin.id)
            .map((s) => ({
              id: String(s.id),
              name: typeof s.name === 'string' && s.name.trim() ? s.name : t('Untitled automation'),
            })),
        )
      },
      () => {},
    )
  }, [plugin.id])
  // What the file is about: itself, and each integration it counts on.
  const about = [
    plugin,
    ...plugin.requires.map((need) => all.find((p) => p.id === need.id)).filter((p): p is Plugin => !!p),
  ]
  const rides = (p: Plugin) => !!p.from && about.some((other) => other.id === p.from && !other.builtin)
  const packed = about.filter((p) => (!p.builtin && !p.from) || rides(p)).map((p) => p.name)
  const named = about.filter((p) => p.builtin).map((p) => p.name)
  const set = (secret: boolean) =>
    about.flatMap((p) =>
      p.params.filter((x) => x.changed && x.filled && x.secret === secret).map((x) => `${p.name} · ${x.label}`),
    )
  const plain = set(false)
  const secret = set(true)
  const anySet = plain.length > 0 || secret.length > 0
  const [settings, setSettings] = useState(anySet)
  const [secrets, setSecrets] = useState(secret.length > 0)
  const [automation, setAutomation] = useState<string | null>(null)
  const sep = listSep()
  const worth = packed.length > 0 || (anySet && settings) || automation !== null
  return (
    <Sheet title={tf('Save “{}” as a file', plugin.name)} width={520} onClose={onClose}>
      <p className="text-[14px] leading-5 text-muted-foreground">
        {t('One file with all of it, for someone to add on their computer: nothing to host, and no address to give')}
      </p>
      {/* Its rows' highlights reach past the text's edge; the text stays on it. */}
      <div className="-mx-2 flex flex-col gap-0.5">
        {packed.length > 0 && <div className="px-2 py-1 text-[12px]">{tf('In the file: {}', packed.join(sep))}</div>}
        {named.length > 0 && (
          <div className="px-2 py-1 text-[12px] text-muted-foreground">
            {tf('Named, not packed, since it comes with Aries: {}', named.join(sep))}
          </div>
        )}
        {anySet && (
          <TickedRow
            on={settings}
            onPress={() => setSettings(!settings)}
            label={t('The settings filled in here')}
            more={[...plain, ...secret].join(sep)}
          />
        )}
        {secret.length > 0 && (
          <TickedRow
            on={settings && secrets}
            disabled={!settings}
            onPress={() => setSecrets(!secrets)}
            label={t('The secrets among them')}
            more={tf('Whoever has the file has these: {}', secret.join(sep))}
          />
        )}
        {made.map((m) => (
          <TickedRow
            key={m.id}
            on={automation === m.id}
            onPress={() => setAutomation(automation === m.id ? null : m.id)}
            label={tf('The automation “{}”, as it is set up', m.name)}
            more={t('Its instructions and choices. Which project it runs in is theirs to pick')}
          />
        ))}
      </div>
      {!worth && (
        <p className="text-[12px] text-warning">
          {t('Nothing to put in the file yet: it comes with Aries, and nothing is set or made with it here')}
        </p>
      )}
      <p className="text-[12px] text-muted-foreground">
        {t('A sign-in is never in the file: whoever adds it signs in themselves')}
      </p>
      <div className="flex items-center gap-2">
        {plugin.params.some((x) => x.filled) && (
          <Button
            variant="ghost"
            className="-ml-2.5"
            onClick={() => {
              onClose()
              void ask('plugin/export', { pluginId: plugin.id }, t("Could not copy the integration's settings"))
            }}
          >
            <Copy />
            {t('Copy settings as text')}
          </Button>
        )}
        <div className="flex-1" />
        <Button variant="secondary" onClick={onClose}>
          {t('Cancel')}
        </Button>
        <Button
          disabled={!worth}
          onClick={() => {
            onClose()
            const which = !settings ? 'none' : secrets ? 'all' : 'plain'
            void ask(
              'plugin/pack',
              { pluginId: plugin.id, settings: which, scheduleId: automation },
              t('Could not make the file'),
            )
          }}
        >
          <Download />
          {t('Save file…')}
        </Button>
      </div>
    </Sheet>
  )
}

/** A file someone handed on, read: what it holds, shown before any of it is installed. */
function TakeInDialog({ file }: { file: HandedFile }) {
  const close = () => useTakeIn.setState({ file: null })
  const installs = file.packages.some((p) => p.included)
  const sep = listSep()
  const drop = () => {
    close()
    void client.request('plugin/discard', { token: file.token }).then(take, () => {})
  }
  return (
    <Sheet title={tf('Add “{}”', file.name)} width={520} onClose={drop}>
      <div className="flex flex-col gap-3">
        {file.packages.map((p) => {
          const [words, tone]: [string, Tone] = p.included
            ? p.here
              ? [t('Replaces the one here'), 'warning']
              : [t('Will be installed'), 'muted']
            : p.builtin
              ? [t('Comes with Aries'), 'muted']
              : p.here
                ? [t('Already here'), 'muted']
                : [t('Not in the file and not here: add it yourself'), 'warning']
          return (
            <div key={p.id || p.name} className="flex items-start gap-3">
              <span className="pt-0.5 text-muted-foreground">
                {p.kind === 'plugin' ? <Layers className="size-4" /> : <Zap className="size-4" />}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-medium">{p.name}</span>
                  <span className={cn('text-[12px]', toneText(tone))}>{words}</span>
                </div>
                {p.description && (
                  <span className="line-clamp-2 text-[12px] text-muted-foreground">{p.description}</span>
                )}
              </div>
            </div>
          )
        })}
        {file.settings.length > 0 && (
          <div className="flex items-start gap-3">
            <Settings className="mt-0.5 size-4 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-[14px] font-medium">{t('Fills in these settings')}</span>
              <span className="text-[12px] text-muted-foreground">
                {file.settings
                  .map((x) => (x.secret ? tf('{} · {} (secret)', x.whose, x.label) : `${x.whose} · ${x.label}`))
                  .join(sep)}
              </span>
            </div>
          </div>
        )}
        {file.automation && (
          <div className="flex items-start gap-3">
            <CalendarClock className="mt-0.5 size-4 text-muted-foreground" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-[14px] font-medium">{tf('Opens the automation “{}”', file.automation)}</span>
              <span className="text-[12px] text-muted-foreground">
                {t('Filled in as it was set up. It is made once you pick its project and create it')}
              </span>
            </div>
          </div>
        )}
      </div>
      {installs && (
        <p className="text-[12px] leading-[18px] text-warning">
          {t('What it installs runs its scripts on that computer: add only what you trust')}
        </p>
      )}
      <Actions onCancel={drop}>
        <Button
          onClick={() => {
            close()
            void ask('plugin/install', { token: file.token }, t('Could not install what the file holds'), 300_000)
          }}
        >
          <Download />
          {t('Add')}
        </Button>
      </Actions>
    </Sheet>
  )
}

/** Whose a parameter is, for `plugin/options`: the plugin's own (`null`), a trigger's or an automation's. */
export type ParamOf = { trigger: string } | { automation: string } | null

/**
 * Some of the choices of a parameter: those its manifest gives and those
 * the integration or plugin lists when asked, to search and tick. `onDone`
 * gets them, commas between.
 */
export function PluginChoicesDialog({
  plugin,
  param,
  of = null,
  onClose,
  onDone,
}: {
  plugin: string
  param: PluginParam
  of?: ParamOf
  onClose: () => void
  onDone: (value: string) => void
}) {
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState(() => pickedOf(param.value))
  const [listed, setListed] = useState<{ ok: PluginChoice[] } | { error: string } | null>(
    param.dynamic ? null : { ok: [] },
  )
  const first = useRef(picked)
  useEffect(() => {
    if (!param.dynamic) return
    client.request('plugin/options', { pluginId: plugin, name: param.name, ...of }, 60_000).then(
      (payload) => {
        const options = Array.isArray(payload.options) ? (payload.options as Json[]) : []
        setListed({
          ok: options
            .map((c) => ({
              value: String(c.value ?? ''),
              label: String(c.label ?? c.value ?? ''),
              hint: String(c.hint ?? ''),
            }))
            .filter((c) => c.value),
        })
      },
      (e: Error) => setListed({ error: e.message }),
    )
  }, [plugin, param, of])
  const shown = useMemo(() => {
    if (!listed) return null
    const choices: PluginChoice[] = [...param.options]
    if ('ok' in listed) for (const c of listed.ok) if (!choices.some((k) => k.value === c.value)) choices.push(c)
    // What is picked already and no longer listed stays to untick.
    for (const v of first.current)
      if (!choices.some((k) => k.value === v)) choices.unshift({ value: v, label: v, hint: '' })
    const needle = query.trim().toLowerCase()
    return choices
      .filter((c) => !needle || c.value.toLowerCase().includes(needle) || c.label.toLowerCase().includes(needle))
      .slice(0, 300)
  }, [listed, param.options, query])
  return (
    <Sheet title={param.label} width={520} onClose={onClose}>
      <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Search')} autoFocus />
      <div className="scroll-thin h-[360px] overflow-y-auto">
        {!shown ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {listed && 'error' in listed && (
              <div className="px-3 py-2 text-[12px] text-destructive">{listed.error}</div>
            )}
            {shown.length === 0 && (
              <div className="px-3 py-2 text-[12px] text-muted-foreground">{t('Nothing matches')}</div>
            )}
            {shown.map((c) => {
              const on = picked.includes(c.value)
              return (
                <button
                  key={c.value}
                  type="button"
                  onClick={() => setPicked(on ? picked.filter((v) => v !== c.value) : [...picked, c.value])}
                  className="flex min-h-8 items-center gap-3 rounded-lg px-3 text-left hover:bg-accent"
                >
                  <span
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center rounded border',
                      on ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
                    )}
                  >
                    {on && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{c.label}</span>
                  {c.hint && <span className="truncate text-[12px] text-muted-foreground">{c.hint}</span>}
                </button>
              )
            })}
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] text-muted-foreground">{tf('{} picked', picked.length)}</span>
        <Button variant="secondary" onClick={onClose}>
          {t('Cancel')}
        </Button>
        <Button
          onClick={() => {
            onDone(picked.join(','))
            onClose()
          }}
        >
          {t('Done')}
        </Button>
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------

function AddCard({ kind }: { kind: Kind }) {
  const [source, setSource] = useState('')
  const adding = usePlugins((s) => !!s.working.add)
  const away = usePlugins((s) => s.away).filter((a) => a.kind === kind)
  const fileInput = useRef<HTMLInputElement>(null)
  const ofPlugins = kind === 'plugin'
  const add = async () => {
    if (await addOrImport(source)) setSource('')
  }
  return (
    <SectionCard className="flex flex-col gap-3 p-4">
      <SectionLabel>{ofPlugins ? t('Add a plugin') : t('Add an integration')}</SectionLabel>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
      >
        <Input
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder={
            ofPlugins ? t('A git address, or a folder') : t('Settings someone sent you, a git address, or a folder')
          }
          className="h-9 flex-1 text-[12px]"
        />
        <Button type="submit" disabled={!source.trim() || adding}>
          {adding ? <Spinner className="size-4 text-primary-foreground" /> : <Download />}
          {t('Add')}
        </Button>
        <Button type="button" variant="outline" onClick={() => fileInput.current?.click()}>
          <File />
          {t('Choose a file…')}
        </Button>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(e) => {
            readHandedFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
      </form>
      <Small>
        {ofPlugins
          ? t(
              'A plugin runs its scripts on that computer, and so do the integrations it brings: add only what you trust',
            )
          : t(
              'One someone shared with you, its settings filled in. It runs its scripts on that computer: add only what you trust',
            )}
      </Small>
      {away.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Small>{t('Comes with Aries:')}</Small>
          {away.map((a) => (
            <Button
              key={a.id}
              size="sm"
              variant="outline"
              onClick={() => void ask('plugin/restore', { pluginId: a.id }, t('Could not bring the integration back'))}
            >
              <Plus />
              {a.name}
            </Button>
          ))}
        </div>
      )}
    </SectionCard>
  )
}

function PluginsList({ kind }: { kind: Kind }) {
  const { list, error } = usePlugins()
  const file = useTakeIn((s) => s.file)
  const [handOn, setHandOn] = useState<Plugin | null>(null)
  const [removing, setRemoving] = useState<Plugin | null>(null)
  useEffect(() => {
    void loadPlugins()
  }, [])
  const installed = list?.filter((p) => p.kind === kind) ?? []
  const ofPlugins = kind === 'plugin'
  return (
    <TitledPage
      title={ofPlugins ? t('Plugins') : t('Integrations')}
      about={
        ofPlugins
          ? t(
              'Automations someone made to hand on, each ready to use. A plugin says which integrations it counts on, and may bring some with it',
            )
          : t(
              'The accounts and services Aries is connected to. Automations start on what they watch for, and answer through them',
            )
      }
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          title={t('Refresh')}
          aria-label={t('Refresh')}
          className="text-muted-foreground"
          onClick={() => void loadPlugins()}
        >
          <RotateCw />
        </Button>
      }
    >
      {error && !list && <Small tone="danger">{error}</Small>}
      {list && installed.length === 0 && (
        <div className="flex flex-col items-center gap-2 py-8">
          {ofPlugins ? (
            <Layers className="size-6 text-muted-foreground/60" />
          ) : (
            <Workflow className="size-6 text-muted-foreground/60" />
          )}
          <span className="text-[14px] text-muted-foreground">
            {ofPlugins ? t('No plugins yet') : t('No integrations yet')}
          </span>
        </div>
      )}
      {!list && !error && (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      )}
      {installed.length > 0 && (
        <div className="flex flex-col gap-4">
          {installed.map((p) => (
            <PluginCard key={p.id} plugin={p} onHandOn={() => setHandOn(p)} onRemove={() => setRemoving(p)} />
          ))}
        </div>
      )}
      <AddCard kind={kind} />
      {handOn && <HandOnDialog plugin={handOn} onClose={() => setHandOn(null)} />}
      {removing && <RemoveDialog plugin={removing} onClose={() => setRemoving(null)} />}
      {file && <TakeInDialog file={file} />}
    </TitledPage>
  )
}

function PluginsPage({ params }: { params?: Record<string, string> }) {
  // `kind=integration`: the older way to ask for the integrations.
  return <PluginsList key={params?.kind ?? 'plugin'} kind={params?.kind === 'integration' ? 'integration' : 'plugin'} />
}

function IntegrationsPage() {
  return <PluginsList kind="integration" />
}

registerPage({ id: 'plugins', label: 'Plugins', icon: <Layers />, component: PluginsPage, sidebarOrder: 40 })
registerPage({ id: 'integrations', label: 'Integrations', icon: <Workflow />, component: IntegrationsPage })
registerCommands([
  {
    id: 'page.plugins',
    label: 'Plugins',
    group: 'Go to',
    keywords: ['extensions', 'add-ons'],
    run: () => showPage('plugins'),
  },
  {
    id: 'page.integrations',
    label: 'Integrations',
    group: 'Go to',
    keywords: ['accounts', 'connect', 'github', 'slack'],
    run: () => showPage('integrations'),
  },
])
