// Plugins and integrations: what the service has installed (from a git
// address or a folder), each turned on or off, set up, updated or removed.
// A plugin brings automations; an integration connects an account or a
// service that automations start on and answer through.

import { ChevronRight, Download, Plug, Puzzle, RotateCw, Trash2, Zap } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import { create } from 'zustand'
import { Button } from '@/components/ui/button'
import { registerCommands, registerPage } from '@/lib/registry'
import { cn } from '@/lib/utils'
import { client, failed, notify, onConnected, showPage } from '@/store/app'
import { awayOf, type Plugin, type PluginParam, pluginNeeds, pluginOf, pluginStanding } from './records'
import { Badge, Card, Confirm, Empty, ErrorLine, Input, Loading, Page, Segmented, Spinner, Switch } from '@/components/blocks'

type Json = Record<string, unknown>
type Kind = Plugin['kind']

interface PluginsState {
  list: Plugin[] | null
  away: { id: string; name: string; kind: Kind }[]
  error?: string
  /** What is being done to which, by id (`add` for the one being added). */
  busy: Record<string, string>
}

const usePlugins = create<PluginsState>(() => ({ list: null, away: [], busy: {} }))

/** Every answer about plugins says which are installed now. */
function take(payload: Json): void {
  if (!Array.isArray(payload.plugins)) return
  usePlugins.setState({
    list: payload.plugins.map(pluginOf).filter((p): p is Plugin => !!p),
    away: awayOf(payload),
    error: undefined,
  })
}

function busy(id: string, what: string | null): void {
  usePlugins.setState((s) => {
    const { [id]: _gone, ...rest } = s.busy
    return { busy: what ? { ...rest, [id]: what } : rest }
  })
}

/** A plugin request; the list as it is afterwards. A git one may take as long as the network does. */
async function ask(type: string, body: Json, id: string, what: string, error: string, timeout = 120_000): Promise<boolean> {
  busy(id, what)
  try {
    take(await client.request(type, body, timeout))
    return true
  } catch (e) {
    failed(error)(e)
    return false
  } finally {
    busy(id, null)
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
  if (usePlugins.getState().list) void loadPlugins()
})

// ---------------------------------------------------------------------------

function Mark({ plugin, size = 32 }: { plugin: Plugin; size?: number }) {
  if (plugin.icon.startsWith('data:'))
    return <img src={plugin.icon} alt="" className="shrink-0 rounded-lg" style={{ width: size, height: size }} />
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold text-white"
      style={{ width: size, height: size, background: plugin.color || (plugin.kind === 'plugin' ? '#c96442' : '#6b6960') }}
    >
      {plugin.name.charAt(0).toUpperCase()}
    </span>
  )
}

function ParamField({ param, value, onChange }: { param: PluginParam; value: string; onChange: (v: string) => void }) {
  if (param.kind === 'switch')
    return <Switch checked={value === 'yes'} onCheckedChange={(on) => onChange(on ? 'yes' : 'no')} aria-label={param.label} />
  const placeholder = param.secret && param.filled ? 'Filled in. Type a new one to replace it' : param.optional ? 'Optional' : 'Not filled in yet'
  return (
    <div className="flex w-full flex-col gap-1">
      <Input
        type={param.secret ? 'password' : 'text'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={param.kind === 'multi' && param.options.length ? param.options.map((o) => o.value).join(', ') : placeholder}
        autoComplete="off"
      />
      {param.kind === 'multi' && param.options.length > 0 && (
        <span className="text-[11.5px] text-muted-foreground">Some of: {param.options.map((o) => o.label).join(', ')} — commas between</span>
      )}
    </div>
  )
}

/** Its own settings, filled in here: only what changed is sent; an empty one goes back to what it comes with. */
function ParamsForm({ plugin }: { plugin: Plugin }) {
  const initial = () => Object.fromEntries(plugin.params.map((p) => [p.name, p.secret ? '' : p.value]))
  const [values, setValues] = useState<Record<string, string>>(initial)
  const saving = usePlugins((s) => s.busy[plugin.id] === 'set')
  // What the service says now, once it says something else (not on every list it sends).
  const said = JSON.stringify(plugin.params)
  useEffect(() => setValues(initial()), [said])
  const changed = plugin.params.filter((p) => (p.secret ? values[p.name] !== '' : values[p.name] !== p.value))
  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed.length) return
    const ok = await ask(
      'plugin/set',
      { pluginId: plugin.id, values: Object.fromEntries(changed.map((p) => [p.name, values[p.name]])) },
      plugin.id,
      'set',
      'Could not save its settings',
    )
    if (ok) notify('Saved')
  }
  return (
    <form onSubmit={(e) => void save(e)} className="flex flex-col gap-3">
      {plugin.params.map((p) => (
        <label key={p.name} className={cn('flex gap-4', p.kind === 'switch' ? 'items-center' : 'items-start')}>
          <span className="w-36 shrink-0 pt-1.5 text-[12.5px]">
            {p.label}
            {p.hint && <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">{p.hint}</span>}
          </span>
          <div className="flex min-w-0 flex-1 justify-start">
            <ParamField param={p} value={values[p.name] ?? ''} onChange={(v) => setValues((s) => ({ ...s, [p.name]: v }))} />
          </div>
        </label>
      ))}
      <div className="flex justify-end">
        <Button type="submit" size="sm" variant="secondary" disabled={!changed.length || saving}>
          {saving && <Spinner className="size-3.5" />}
          Save settings
        </Button>
      </div>
    </form>
  )
}

function PluginCard({ plugin }: { plugin: Plugin }) {
  const all = usePlugins((s) => s.list) ?? []
  const doing = usePlugins((s) => s.busy[plugin.id])
  const needs = pluginNeeds(plugin)
  const [open, setOpen] = useState(needs.length > 0)
  const [removing, setRemoving] = useState(false)
  const standing = pluginStanding(plugin)
  const bringer = plugin.from ? (all.find((p) => p.id === plugin.from)?.name ?? plugin.from) : undefined
  const brings =
    plugin.kind === 'plugin'
      ? plugin.automations.map((a) => a.name).filter(Boolean)
      : plugin.triggers.map((t) => t.label).filter(Boolean)
  const hasDetails = plugin.params.length > 0 || plugin.setup || brings.length > 0 || plugin.skills.length > 0 || plugin.mcp.length > 0 || plugin.requires.length > 0

  return (
    <Card className={cn(!plugin.enabled && 'bg-muted/30')}>
      <div className="flex items-start gap-3 p-4">
        <Mark plugin={plugin} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn('text-[13.5px] font-medium', !plugin.enabled && 'text-foreground/60')}>{plugin.name}</span>
            {plugin.version && <span className="font-mono text-[11px] text-muted-foreground">{plugin.version}</span>}
            <Badge tone={standing.tone}>{standing.label}</Badge>
            {plugin.builtin && <Badge>Comes with Sophon</Badge>}
          </div>
          {plugin.description && <p className="mt-1 text-[12.5px] leading-snug text-muted-foreground">{plugin.description}</p>}
          {plugin.error && <p className="selectable mt-1 text-[12px] text-destructive">{plugin.error}</p>}
          <p className="mt-1 text-[11.5px] text-muted-foreground">
            {[
              plugin.account && `Set up as ${plugin.account}`,
              plugin.uses > 0 && `${plugin.uses} ${plugin.uses === 1 ? 'automation uses' : 'automations use'} it${plugin.active < plugin.uses ? `, ${plugin.active} active` : ''}`,
              bringer && `Came with ${bringer}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {doing && <Spinner className="mr-1 size-3.5" />}
          {plugin.git && (
            <Button variant="ghost"
              size="icon-xs"
              title="Update from its git address"
              className="text-muted-foreground"
              disabled={!!doing}
              onClick={() =>
                void ask('plugin/update', { pluginId: plugin.id }, plugin.id, 'update', 'Could not update it').then((ok) => ok && notify(`${plugin.name} is up to date`))
              }
            >
              <RotateCw className="size-3.5" />
            </Button>
          )}
          {!plugin.from && (
            <Button variant="ghost" size="icon-xs" title={plugin.kind === 'plugin' ? 'Remove plugin' : 'Remove integration'} className="text-muted-foreground" disabled={!!doing} onClick={() => setRemoving(true)}>
              <Trash2 className="size-3.5" />
            </Button>
          )}
          <Switch
            className="ml-1.5"
            checked={plugin.enabled}
            disabled={!!doing}
            onCheckedChange={(enabled) => void ask('plugin/enable', { pluginId: plugin.id, enabled }, plugin.id, 'enable', 'Could not turn it on or off')}
            aria-label={`${plugin.name} on`}
          />
        </div>
      </div>
      {hasDetails && (
        <>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="flex h-9 w-full items-center gap-1.5 border-t px-4 text-[12px] text-muted-foreground hover:bg-accent/40 hover:text-foreground"
          >
            <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
            {plugin.params.length ? (needs.length ? `Settings · to fill in: ${needs.join(', ')}` : 'Settings') : 'Details'}
          </button>
          {open && (
            <div className="flex flex-col gap-4 border-t bg-muted/20 px-4 py-4 pl-[60px]">
              {!plugin.enabled && (
                <p className="text-[12px] text-muted-foreground">
                  {plugin.kind === 'plugin'
                    ? 'Automations made from it do nothing until it is turned on again.'
                    : 'Its triggers start nothing and nothing can send through it until it is turned on again.'}
                </p>
              )}
              {plugin.params.length > 0 && <ParamsForm plugin={plugin} />}
              {plugin.setup && (
                <div className="flex items-center gap-3">
                  <span className="w-36 shrink-0 text-[12.5px]">{plugin.setupLabel || 'Sign-in'}</span>
                  <span className="flex-1 text-[12px] text-muted-foreground">
                    {doing === 'setup' ? 'Finish it in the browser that opened…' : plugin.account ? `Set up as ${plugin.account}` : 'Not set up yet'}
                  </span>
                  <Button
                    size="sm"
                    variant={plugin.account ? 'outline' : 'default'}
                    disabled={!!doing || needs.length > 0}
                    title={needs.length ? 'Fill in its settings first' : undefined}
                    onClick={() => void ask('plugin/setup', { pluginId: plugin.id }, plugin.id, 'setup', 'The setup did not finish', 340_000)}
                  >
                    {plugin.account ? 'Again' : 'Set up'}
                  </Button>
                </div>
              )}
              {plugin.requires.length > 0 && (
                <Info label="Counts on">
                  {plugin.requires.map((r) => (
                    <span key={r.id} className="mr-2 inline-flex items-center gap-1">
                      {r.name}
                      <Badge tone={r.ready ? 'success' : 'warning'}>{r.ready ? 'Ready' : r.installed ? 'Not set up' : 'Not installed'}</Badge>
                    </span>
                  ))}
                </Info>
              )}
              {brings.length > 0 && (
                <Info label={plugin.kind === 'plugin' ? 'Automations' : 'Triggers'}>
                  {brings.join(', ')}
                  {plugin.kind === 'plugin' && (
                    <Button size="sm" variant="ghost" className="ml-2 h-6 px-2 text-[12px]" onClick={() => showPage('schedules')}>
                      <Zap className="size-3.5" />
                      New automation
                    </Button>
                  )}
                </Info>
              )}
              {plugin.skills.length > 0 && <Info label="Skills">{plugin.skills.map((k) => k.name).join(', ')}</Info>}
              {plugin.mcp.length > 0 && <Info label="MCP servers">{plugin.mcp.join(', ')}</Info>}
            </div>
          )}
        </>
      )}
      <Confirm
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${plugin.name}?`}
        about={
          plugin.builtin
            ? 'It is put away; it can be brought back from this page.'
            : `It goes, with what it kept on this computer.${plugin.uses ? ' The automations that use it stop working.' : ''}`
        }
        confirm="Remove"
        onConfirm={() =>
          void ask('plugin/remove', { pluginId: plugin.id }, plugin.id, 'remove', 'Could not remove it').then((ok) => ok && notify(`${plugin.name} removed`))
        }
      />
    </Card>
  )
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-4 text-[12.5px]">
      <span className="w-36 shrink-0 text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1 text-foreground/85">{children}</div>
    </div>
  )
}

function AddForm({ kind }: { kind: Kind }) {
  const [source, setSource] = useState('')
  const adding = usePlugins((s) => s.busy.add)
  const add = async (e: FormEvent) => {
    e.preventDefault()
    const text = source.trim()
    if (!text) return
    // Settings someone handed on, pasted, come in through `plugin/import`.
    const settings = text.includes('sophon-integration:')
    const ok = await ask(settings ? 'plugin/import' : 'plugin/add', settings ? { config: text } : { source: text }, 'add', 'add', 'Could not add it', 300_000)
    if (ok) {
      setSource('')
      notify(kind === 'plugin' ? 'Plugin added' : 'Integration added')
    }
  }
  return (
    <Card className="p-4">
      <form onSubmit={(e) => void add(e)} className="flex gap-2">
        <Input
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder={kind === 'plugin' ? 'A git address, or a folder on this computer' : 'Settings someone sent you, a git address, or a folder'}
          className="font-mono text-[12.5px]"
        />
        <Button variant="ghost" type="submit" disabled={!source.trim() || !!adding}>
          {adding ? <Spinner className="size-3.5 text-primary-foreground" /> : <Download />}
          Add
        </Button>
      </form>
      <p className="mt-2 text-[11.5px] leading-relaxed text-muted-foreground">
        {kind === 'plugin'
          ? 'A plugin runs its scripts on this computer, and so do the integrations it brings: add only what you trust.'
          : 'An integration runs its scripts on this computer: add only what you trust.'}
      </p>
    </Card>
  )
}

function PluginsPage({ params }: { params?: Record<string, string> }) {
  const { list, away, error } = usePlugins()
  const [kind, setKind] = useState<Kind>(params?.kind === 'integration' ? 'integration' : 'plugin')
  useEffect(() => {
    void loadPlugins()
  }, [])
  const shown = list?.filter((p) => p.kind === kind) ?? null
  const putAway = away.filter((a) => a.kind === kind)
  const ofPlugins = kind === 'plugin'

  return (
    <Page
      title="Plugins"
      about={
        ofPlugins
          ? 'Automations someone made to hand on, each ready to use. A plugin says which integrations it counts on, and may bring some with it.'
          : 'The accounts and services Sophon is connected to. Automations start on what they watch for, and answer through them.'
      }
      actions={
        <>
          <Segmented
            value={kind}
            onChange={setKind}
            options={[
              { id: 'plugin', label: 'Plugins' },
              { id: 'integration', label: 'Integrations' },
            ]}
          />
          <Button variant="ghost" size="icon" title="Refresh" className="text-muted-foreground" onClick={() => void loadPlugins()}>
            <RotateCw />
          </Button>
        </>
      }
    >
      {error && !list && <ErrorLine message={`Could not load plugins: ${error}`} onRetry={() => void loadPlugins()} className="mb-4" />}
      {!shown && !error && <Loading rows={3} />}
      {shown && (
        <div className="flex flex-col gap-3">
          {shown.length === 0 && (
            <Empty icon={ofPlugins ? <Puzzle /> : <Plug />} title={ofPlugins ? 'No plugins yet' : 'No integrations yet'}>
              Add one from its git address or a folder below.
            </Empty>
          )}
          {shown.map((p) => (
            <PluginCard key={p.id} plugin={p} />
          ))}
          <h2 className="mt-4 px-0.5 text-[13px] font-semibold">{ofPlugins ? 'Add a plugin' : 'Add an integration'}</h2>
          <AddForm kind={kind} />
          {putAway.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 px-0.5 pt-1 text-[12px] text-muted-foreground">
              Comes with Sophon:
              {putAway.map((a) => (
                <Button key={a.id} size="sm" variant="outline" onClick={() => void ask('plugin/restore', { pluginId: a.id }, a.id, 'restore', 'Could not bring it back')}>
                  {a.name}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
    </Page>
  )
}

registerPage({ id: 'plugins', label: 'Plugins', icon: <Puzzle />, component: PluginsPage, sidebarOrder: 40 })
registerCommands([
  { id: 'page.plugins', label: 'Plugins', group: 'Go to', keywords: ['extensions', 'add-ons'], run: () => showPage('plugins') },
  { id: 'page.integrations', label: 'Integrations', group: 'Go to', keywords: ['accounts', 'connect', 'github', 'slack'], run: () => showPage('plugins', { kind: 'integration' }) },
])
