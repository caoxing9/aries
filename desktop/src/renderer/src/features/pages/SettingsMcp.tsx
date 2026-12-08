// Settings › MCP: the MCP servers every agent has, from each one's own file (`mcp_servers.rs`):
// one list, the agents that have each marked, one given to every agent, added, changed and
// removed for the agents picked. A secret is best `${NAME}`, its value in Environment; what
// magpie wrote is magpie's, shown and left alone.

import { Cable, MoreHorizontal, Pencil, Plus, Share2, Trash2, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Badge, Confirm, Empty, ErrorLine, Input, Modal, SearchField, Segmented, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { client, failed, notify } from '@/store/app'
import { ProviderMark } from '../ProviderMark'
import { SCard } from './settingsKit'
import { MagpieBadge } from './SettingsSkills'

export type Transport = 'stdio' | 'http' | 'sse'

export interface McpServerDef {
  transport: Transport
  command: string
  args: string[]
  env: Record<string, string>
  url: string
  headers: Record<string, string>
}

export interface McpAgentState {
  has: boolean
  /** It has it as most do. */
  same?: boolean
  enabled?: boolean
  /** Its own, when not as most have it. */
  server?: McpServerDef
  /** Magpie wrote it there. */
  magpie: boolean
  /** Why it cannot have it as most do. */
  why?: string
}

export interface McpEntry {
  name: string
  server: McpServerDef
  magpie: boolean
  agents: Record<string, McpAgentState>
}

export interface McpAgent {
  id: string
  present: boolean
  files: string[]
}

const AGENTS: [string, string][] = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['gemini', 'Gemini'],
  ['antigravity', 'Antigravity'],
  ['grok', 'Grok'],
]
const label = (id: string): string => AGENTS.find(([a]) => a === id)?.[1] ?? id

/** What a value said to be secret comes as, and is kept as when it goes back so. */
export const MASK = '••••••'

/** A command line as words, quotes keeping spaces in one. */
export function splitCommand(line: string): string[] {
  const words: string[] = []
  let word = ''
  let quote: string | null = null
  let started = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i]
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i]
      started = true
    } else if (/\s/.test(c)) {
      if (started) words.push(word)
      word = ''
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (started) words.push(word)
  return words
}

/** Words as a command line, those with spaces or quotes quoted. */
export function joinCommand(words: string[]): string {
  return words.map((w) => (w === '' || /[\s"'\\$`]/.test(w) ? `'${w.replace(/'/g, `'\\''`)}'` : w)).join(' ')
}

const wholeRef = (v: string): string | null => /^\$\{?([A-Za-z0-9_]+)\}?$/.exec(v)?.[1] ?? null

/** Why `agent` cannot have `server`, as the service says it (`entry`). */
export function whyNot(agent: string, server: McpServerDef): string | null {
  const values = [...Object.values(server.env), ...Object.values(server.headers)]
  if ((agent === 'codex' || agent === 'grok') && server.transport === 'sse')
    return tf('{} has no SSE servers', label(agent))
  if (agent === 'antigravity' && values.some((v) => v.includes('${') || wholeRef(v)))
    return t('Antigravity cannot read a ${NAME} from Aries’s variables')
  if (agent !== 'codex') return null
  if (server.transport === 'stdio') {
    for (const [key, value] of Object.entries(server.env)) {
      const ref = wholeRef(value)
      if (ref && ref !== key) return tf('Codex passes a variable on only by its own name: {}', key)
      if (!ref && value.includes('${')) return tf('Codex cannot put a ${NAME} inside {}', key)
    }
  } else {
    for (const [key, value] of Object.entries(server.headers)) {
      const bearer = key.toLowerCase() === 'authorization' && wholeRef(value.replace(/^Bearer /, ''))
      if (!wholeRef(value) && !bearer && value.includes('${')) return tf('Codex cannot put a ${NAME} inside {}', key)
    }
  }
  return null
}

/** Agents here that could have it and do not, magpie's left out. */
export function missing(entry: McpEntry, agents: McpAgent[]): string[] {
  return agents
    .filter((a) => a.present && !entry.agents[a.id]?.has && !entry.agents[a.id]?.why && !entry.agents[a.id]?.magpie)
    .map((a) => a.id)
}

export function filterServers(servers: McpEntry[], query: string): McpEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return servers
  return servers.filter((s) => s.name.toLowerCase().includes(needle) || target(s.server).toLowerCase().includes(needle))
}

const target = (s: McpServerDef): string => (s.transport === 'stdio' ? joinCommand([s.command, ...s.args]) : s.url)

/** Which agents have it: their marks, faint for those that do not. */
function Marks({ entry, agents }: { entry: McpEntry; agents: McpAgent[] }) {
  return (
    <span className="flex items-center gap-1">
      {agents.map(({ id }) => {
        const a = entry.agents[id]
        const name = label(id)
        const said = !a?.has
          ? a?.why
            ? `${tf('{} does not have it', name)}: ${a.why}`
            : tf('{} does not have it', name)
          : a.enabled === false
            ? tf('Turned off in {}', name)
            : a.same === false
              ? tf('{} has it otherwise', name)
              : tf('{} has it', name)
        return (
          <span
            key={id}
            title={said}
            className={cn(
              'relative flex',
              (!a?.has || a.enabled === false) && 'opacity-25 grayscale',
              a?.has && a.same === false && 'rounded-full ring-1 ring-warning ring-offset-1 ring-offset-background',
            )}
          >
            <ProviderMark family={id} size={14} />
          </span>
        )
      })}
    </span>
  )
}

function ServerRow({
  entry,
  agents,
  onOpen,
  onShare,
  onRemove,
}: {
  entry: McpEntry
  agents: McpAgent[]
  onOpen: () => void
  onShare: () => void
  onRemove: () => void
}) {
  const lacking = missing(entry, agents)
  const differs = agents.some((a) => entry.agents[a.id]?.same === false)
  // Only magpie's: nothing here to change.
  const magpies = agents.every((a) => !entry.agents[a.id]?.has || entry.agents[a.id]?.magpie)
  return (
    <div
      role="button"
      tabIndex={0}
      data-mcp={entry.name}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      className="group relative flex cursor-pointer items-center gap-2.5 border-b border-border/50 py-2.5 pr-4 pl-4 transition-colors last:border-b-0 hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:outline-none"
    >
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium">{entry.name}</span>
          {entry.server.transport !== 'stdio' && <Badge>{entry.server.transport.toUpperCase()}</Badge>}
          {entry.magpie && <MagpieBadge />}
          {lacking.length > 0 && !magpies && <Badge>{t('Not shared')}</Badge>}
          {differs && <Badge tone="warning">{t('Differs')}</Badge>}
        </div>
        <Marks entry={entry} agents={agents} />
        <p className="col-span-2 truncate font-mono text-[11.5px] leading-5 text-muted-foreground">
          {target(entry.server)}
        </p>
      </div>
      <div
        className="pointer-events-none absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-1 rounded-lg border bg-popover p-0.5 opacity-0 shadow-sm transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {lacking.length > 0 && !magpies && (
          <Button size="sm" variant="ghost" className="h-7" onClick={onShare}>
            <Share2 />
            {t('Share it')}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" className="size-7" aria-label={tf('Actions for {}', entry.name)}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onOpen}>
              <Pencil />
              {magpies ? t('View details') : t('Edit…')}
            </DropdownMenuItem>
            {lacking.length > 0 && !magpies && (
              <DropdownMenuItem onSelect={onShare}>
                <Share2 />
                {t('Share with every agent')}
              </DropdownMenuItem>
            )}
            {!magpies && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={onRemove}>
                  <Trash2 />
                  {t('Remove…')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}

/** Names and values, a row each, one more to fill in. */
function Pairs({
  label,
  pairs,
  onChange,
  keyHint,
  readOnly,
  vars,
}: {
  label: string
  pairs: [string, string][]
  onChange: (pairs: [string, string][]) => void
  keyHint: string
  readOnly: boolean
  vars: string[]
}) {
  const set = (i: number, at: 0 | 1, value: string): void => {
    const next = pairs.map((p) => [...p] as [string, string])
    if (i === next.length) next.push(['', ''])
    next[i][at] = value
    onChange(next)
  }
  const rows = readOnly ? pairs : [...pairs, ['', ''] as [string, string]]
  return (
    <Field label={label}>
      <div className="flex flex-col gap-1.5">
        {rows.map(([key, value], i) => (
          <div key={i} className="flex items-center gap-1.5">
            <Input
              className="h-8 w-[38%] font-mono text-[12px]"
              placeholder={keyHint}
              value={key}
              readOnly={readOnly}
              onChange={(e) => set(i, 0, e.target.value)}
            />
            <Input
              className="h-8 flex-1 font-mono text-[12px]"
              placeholder={t('Value, or ${NAME}')}
              list="mcp-vars"
              value={value}
              readOnly={readOnly}
              onFocus={(e) => value === MASK && !readOnly && e.target.select()}
              onChange={(e) => set(i, 1, e.target.value)}
            />
            {!readOnly && (
              <Button
                size="icon"
                variant="ghost"
                className={cn('size-7', i === pairs.length && 'invisible')}
                aria-label={t('Remove')}
                onClick={() => onChange(pairs.filter((_, j) => j !== i))}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        ))}
        <datalist id="mcp-vars">
          {vars.map((v) => (
            <option key={v} value={`\${${v}}`} />
          ))}
        </datalist>
      </div>
    </Field>
  )
}

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-[12.5px]">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-[11.5px] leading-snug text-muted-foreground">{hint}</span>}
    </label>
  )
}

const pairsOf = (r: Record<string, string>): [string, string][] => Object.entries(r)
const recordOf = (p: [string, string][]): Record<string, string> =>
  Object.fromEntries(p.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]))

/** A server added or changed, for the agents picked. */
function ServerForm({
  entry,
  agents,
  vars,
  onClose,
  onSaved,
}: {
  /** The one changed; none when one is added. */
  entry: McpEntry | null
  agents: McpAgent[]
  vars: string[]
  onClose: () => void
  onSaved: (payload: Record<string, unknown>) => void
}) {
  const start = entry?.server
  const [name, setName] = useState(entry?.name ?? '')
  const [transport, setTransport] = useState<Transport>(start?.transport ?? 'stdio')
  const [command, setCommand] = useState(start ? joinCommand([start.command, ...start.args].filter(Boolean)) : '')
  const [url, setUrl] = useState(start?.url ?? '')
  const [env, setEnv] = useState<[string, string][]>(pairsOf(start?.env ?? {}))
  const [headers, setHeaders] = useState<[string, string][]>(pairsOf(start?.headers ?? {}))
  const here = agents.filter((a) => a.present || entry?.agents[a.id]?.has)
  const magpieIn = (id: string): boolean => entry?.agents[id]?.magpie === true
  const [picked, setPicked] = useState<Set<string>>(
    () =>
      new Set(
        entry
          ? here.filter((a) => entry.agents[a.id]?.has).map((a) => a.id)
          : here.filter((a) => a.present).map((a) => a.id),
      ),
  )
  const [busy, setBusy] = useState(false)
  const readOnly = !!entry && here.every((a) => !entry.agents[a.id]?.has || magpieIn(a.id))
  const words = splitCommand(command)
  const server: McpServerDef = {
    transport,
    command: transport === 'stdio' ? (words[0] ?? '') : '',
    args: transport === 'stdio' ? words.slice(1) : [],
    env: transport === 'stdio' ? recordOf(env) : {},
    url: transport === 'stdio' ? '' : url.trim(),
    headers: transport === 'stdio' ? {} : recordOf(headers),
  }
  const nameOk = /^[A-Za-z0-9_-]{1,64}$/.test(name)
  const ready =
    nameOk &&
    (transport === 'stdio' ? !!server.command : /^https?:\/\/\S+$/.test(server.url)) &&
    [...picked].some((id) => !whyNot(id, server) && !magpieIn(id))
  const save = (): void => {
    setBusy(true)
    const to = [...picked].filter((id) => !whyNot(id, server) && !magpieIn(id))
    // Those unticked lose it; those it cannot be written for keep theirs.
    const drop = here
      .filter((a) => entry?.agents[a.id]?.has && !picked.has(a.id) && !whyNot(a.id, server) && !magpieIn(a.id))
      .map((a) => a.id)
    client
      .request('mcp/save', { name, previous: entry?.name, server, agents: to, drop }, 30_000)
      .then((p) => {
        onSaved(p)
        onClose()
        notify(entry ? tf('Saved {}', name) : tf('Added {}', name))
      })
      .catch(failed(t('Could not save the server')))
      .finally(() => setBusy(false))
  }
  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      width={560}
      title={entry ? entry.name : t('Add an MCP server')}
      about={readOnly ? t('Kept by Magpie: change it there') : undefined}
      footer={
        readOnly ? (
          <Button variant="secondary" onClick={onClose}>
            {t('Close')}
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('Cancel')}
            </Button>
            <Button disabled={!ready || busy} onClick={save}>
              {busy && <Spinner />}
              {entry ? t('Save') : t('Add')}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 pb-3">
        <Field label={t('Name')} hint={name && !nameOk ? t('Letters, digits, - and _') : undefined}>
          <Input
            className="h-8"
            value={name}
            readOnly={readOnly}
            autoFocus={!entry}
            placeholder="github"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t('Kind')}>
          <Segmented<Transport>
            value={transport}
            onChange={(v) => !readOnly && setTransport(v)}
            options={[
              { id: 'stdio', label: t('Command') },
              { id: 'http', label: 'HTTP' },
              { id: 'sse', label: 'SSE' },
            ]}
          />
        </Field>
        {transport === 'stdio' ? (
          <>
            <Field label={t('Command')} hint={t('Run on this Mac, e.g. npx -y @modelcontextprotocol/server-github')}>
              <Input
                className="h-8 font-mono text-[12px]"
                value={command}
                readOnly={readOnly}
                placeholder="npx -y @modelcontextprotocol/server-github"
                onChange={(e) => setCommand(e.target.value)}
              />
            </Field>
            <Pairs
              label={t('Environment variables')}
              pairs={env}
              onChange={setEnv}
              keyHint="GITHUB_TOKEN"
              readOnly={readOnly}
              vars={vars}
            />
          </>
        ) : (
          <>
            <Field label="URL">
              <Input
                className="h-8 font-mono text-[12px]"
                value={url}
                readOnly={readOnly}
                placeholder="https://mcp.example.com/mcp"
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
            <Pairs
              label={t('Headers')}
              pairs={headers}
              onChange={setHeaders}
              keyHint="Authorization"
              readOnly={readOnly}
              vars={vars}
            />
          </>
        )}
        {!readOnly && (
          <p className="-mt-2 text-[11.5px] leading-snug text-muted-foreground">
            {t(
              'Write a secret as ${NAME} and keep its value in Settings › Environment: every agent is started with it, and it stays out of their files.',
            )}
          </p>
        )}
        <Field label={t('Agents that have it')}>
          <div className="flex flex-col gap-1.5">
            {here.map((a) => {
              const why = whyNot(a.id, server)
              const magpie = magpieIn(a.id)
              const off = readOnly || !!why || magpie
              return (
                <label
                  key={a.id}
                  className={cn('flex items-center gap-2 text-[12.5px]', off && 'text-muted-foreground')}
                >
                  <Checkbox
                    checked={picked.has(a.id) && !why}
                    disabled={off}
                    onCheckedChange={(on) =>
                      setPicked((all) => {
                        const next = new Set(all)
                        if (on) next.add(a.id)
                        else next.delete(a.id)
                        return next
                      })
                    }
                  />
                  <ProviderMark family={a.id} size={13} />
                  {label(a.id)}
                  {magpie && <MagpieBadge />}
                  {entry?.agents[a.id]?.same === false && !magpie && (
                    <Badge tone="warning">{t('Has it otherwise: saving replaces it')}</Badge>
                  )}
                  {why && <span className="truncate text-[11.5px]">{why}</span>}
                </label>
              )
            })}
          </div>
        </Field>
      </div>
    </Modal>
  )
}

export function McpSection() {
  const [servers, setServers] = useState<McpEntry[] | null>(null)
  const [agents, setAgents] = useState<McpAgent[]>([])
  const [error, setError] = useState<string>()
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<McpEntry | 'new' | null>(null)
  const [removing, setRemoving] = useState<McpEntry | null>(null)
  const [busy, setBusy] = useState(false)
  const [vars, setVars] = useState<string[]>([])
  const take = (p: Record<string, unknown>): void => {
    setServers((p.servers as McpEntry[]) ?? [])
    setAgents((p.agents as McpAgent[]) ?? [])
    const missed = (p.failed as { agent: string; error: string }[] | undefined) ?? []
    if (missed.length) notify(missed.map((f) => `${label(f.agent)}: ${f.error}`).join('\n'), 'error')
  }
  const load = (): void => {
    setError(undefined)
    client
      .request('mcp/list', {}, 30_000)
      .then(take)
      .catch((e: Error) => setError(e.message))
    client
      .request('env/list', {}, 30_000)
      .then((p) => setVars(((p.vars as { name: string }[]) ?? []).map((v) => v.name)))
      .catch(() => {})
  }
  useEffect(load, [])
  const here = useMemo(() => agents.filter((a) => a.present), [agents])
  const shown = useMemo(() => filterServers(servers ?? [], query), [servers, query])
  const unshared = useMemo(
    () => (servers ?? []).filter((s) => missing(s, here).length > 0 && !s.magpie),
    [servers, here],
  )
  const share = async (entries: McpEntry[]): Promise<void> => {
    setBusy(true)
    try {
      for (const entry of entries) {
        const from = here.find((a) => entry.agents[a.id]?.has && entry.agents[a.id]?.same !== false)?.id
        take(await client.request('mcp/share', { name: entry.name, from }, 30_000))
      }
      notify(entries.length === 1 ? tf('Every agent has {} now', entries[0].name) : t('Every agent has them now'))
    } catch (e) {
      failed(t('Could not share the server'))(e as Error)
    } finally {
      setBusy(false)
    }
  }
  const remove = (entry: McpEntry): void => {
    setBusy(true)
    client
      .request('mcp/remove', { names: [entry.name] }, 30_000)
      .then((p) => {
        take(p)
        setRemoving(null)
        notify(tf('Removed {}', entry.name))
      })
      .catch(failed(t('Could not remove the server')))
      .finally(() => setBusy(false))
  }
  if (error) return <ErrorLine message={error} onRetry={load} />
  if (!servers)
    return (
      <SCard>
        <div className="flex p-4">
          <Spinner />
        </div>
      </SCard>
    )
  return (
    <>
      <div className="flex items-center gap-2">
        <SearchField value={query} onChange={setQuery} placeholder={t('Search MCP servers')} className="flex-1" />
        <Button size="sm" className="h-8" onClick={() => setEditing('new')}>
          <Plus />
          {t('Add')}
        </Button>
      </div>
      {unshared.length > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/8 py-1.5 pr-1.5 pl-3 text-[12.5px]">
          <Share2 className="size-3.5 shrink-0 text-warning" />
          <span className="flex-1">
            {unshared.length === 1
              ? t('1 server is not shared with every agent')
              : tf('{} servers are not shared with every agent', unshared.length)}
          </span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void share(unshared)}>
            {t('Share them all')}
          </Button>
        </div>
      )}
      <SCard id="setting-mcp-servers">
        {servers.length === 0 ? (
          <div className="p-4">
            <Empty icon={<Cable />} title={t('No MCP servers yet')}>
              {t('Servers an agent has, in ~/.claude.json, ~/.codex/config.toml or the others’ files, show here')}
            </Empty>
          </div>
        ) : shown.length === 0 ? (
          <div className="py-8 text-center text-[12.5px] text-muted-foreground">{t('No servers match')}</div>
        ) : (
          shown.map((s) => (
            <ServerRow
              key={s.name}
              entry={s}
              agents={here}
              onOpen={() => setEditing(s)}
              onShare={() => void share([s])}
              onRemove={() => setRemoving(s)}
            />
          ))
        )}
      </SCard>
      <p className="px-1 text-[12px] leading-snug text-muted-foreground">
        {t(
          'Each agent keeps its servers in its own file: Aries writes each the way it reads them, keeps the rest of the file as it was, and copies it aside first. Agents have a change from their next conversation.',
        )}
      </p>
      {editing && (
        <ServerForm
          entry={editing === 'new' ? null : editing}
          agents={agents}
          vars={vars}
          onClose={() => setEditing(null)}
          onSaved={take}
        />
      )}
      <Confirm
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={tf('Remove {}?', removing?.name ?? '')}
        about={
          removing &&
          (removing.magpie
            ? t('Every agent but those Magpie gave it to loses it. A copy of each file is kept first.')
            : t('Every agent loses it. A copy of each file is kept first.'))
        }
        confirm={t('Remove')}
        onConfirm={() => removing && remove(removing)}
      />
    </>
  )
}
