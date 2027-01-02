import { Bot, Check, ChevronDown, Globe, KeyRound } from 'lucide-react'
import { type ReactNode, useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useStore } from 'zustand'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, tf } from '@/i18n'
import { askWarning, type GuestLink } from '@/lib/appClient'
import { client, failed, type NewAgent, notify, openMade, useApp } from '@/store/app'
import { type Agent, isRunning, type Project, type Provider, providerAvailable } from '@aries/core/model'
import { agentInput, emptySession, type Session } from '@aries/core/session'
import { type BorrowAnswer, type BorrowAsk, type LentFolder, visible } from '../../../../shared/borrow'
import type { HostView } from '../../../../shared/hosts'
import { trustedAgents } from '../agent/pickers'
import { ProvidersOf } from '../composer/providers'
import { computerKey, useOthers } from './others'
import { followComputers, onAnotherComputer, useHosts } from './store'

interface Borrow {
  asks: BorrowAsk[]
  folders: LentFolder[]
  on: Record<string, string>
  loose: BorrowAsk[]
}

export const useBorrow = create<Borrow>(() => ({ asks: [], folders: [], on: {}, loose: [] }))

const api = () => window.aries.borrow

async function refresh(): Promise<void> {
  const [asks, folders] = await Promise.all([api().asks(), api().list()])
  useBorrow.setState({ asks, folders })
  if (folders.length) followComputers()
  place()
}

const NONE: LentFolder[] = []
let projects: { of: unknown; list: Project[] } = { of: null, list: [] }

function place(): void {
  const state = useHosts.getState().state
  const here = !!state && !onAnotherComputer(state)
  const { asks, folders } = useBorrow.getState()
  const mine = useApp.getState().projects
  if (projects.of !== mine) projects = { of: mine, list: Object.values(mine) }
  const links: Record<string, GuestLink> = {}
  for (const [key, session] of Object.entries(useOthers.getState().sessions)) links[key] = session.client
  client.setGuests({
    here,
    places: here ? folders.filter((f) => !f.worker) : NONE,
    links,
    projects: projects.list,
    asks,
  })
}

export function startBorrowClient(): void {
  if (!window.aries?.borrow) return
  client.answer = (id, answer) => void api().answer(id, answer)
  client.setUnasked = (place, agentId, unasked) => void api().setUnasked(place, agentId, unasked)
  client.onGuests(() => {
    const on = client.guestIds()
    const { on: before, asks, loose } = useBorrow.getState()
    const same = Object.keys(on).length === Object.keys(before).length && Object.keys(on).every((k) => k in before)
    const left = asks.filter((a) => !client.agentAsking(a))
    if (!same) useBorrow.setState({ on })
    if (left.length || loose.length) useBorrow.setState({ loose: left })
  })
  api().onChanged(() => void refresh())
  useOthers.subscribe(place)
  useHosts.subscribe((s, before) => s.state !== before.state && place())
  useApp.subscribe((s, before) => s.projects !== before.projects && place())
  void refresh()
}

export const isRemoteEligibleProvider = (p: Provider): boolean =>
  providerAvailable(p) && (p.family ?? p.id) === 'claude'

export function remoteProvidersOf(host: string): Provider[] {
  const session = useOthers.getState().sessions[computerKey(host)]
  const raw = session?.store.getState().providers ?? []
  const usable = raw.filter(isRemoteEligibleProvider)
  const trusted = useHosts.getState().state?.lenders.find((h) => h.id === host)?.trusted === true
  return trusted ? trustedAgents(usable) : usable
}

export function useAgentsHost(id: string | undefined): HostView | null {
  const guestHost = useBorrow((s) => (id ? s.on[id] : undefined))
  const hostedId = useApp((s) => (id ? s.agents[id]?.agentHostId : undefined))
  const host = guestHost ?? hostedId
  return useHosts((s) => (host && s.state?.lenders.find((h) => h.id === host)) || null)
}

export function useRemoteHostState(host: string | null): {
  connected: boolean
  connecting: boolean
  trusted: boolean
  providers: Provider[]
} {
  const session = useOthers((s) => (host ? s.sessions[computerKey(host)] : undefined))
  const conn = useStore((session?.store ?? nothing) as Session['store'], (s) => s.conn)
  const raw = useStore((session?.store ?? nothing) as Session['store'], (s) => s.providers)
  const trusted = useTrusted(host)
  const providers = useMemo(() => {
    if (!host) return []
    const usable = raw.filter(isRemoteEligibleProvider)
    return trusted ? trustedAgents(usable) : usable
  }, [host, trusted, raw])
  return {
    connected: !!host && conn.status === 'open',
    connecting: !!host && (!session || (conn.status === 'connecting' && !conn.error && conn.attempt === 0)),
    trusted,
    providers,
  }
}

export function AgentOfLabel({ agentId }: { agentId: string }) {
  const host = useAgentsHost(agentId)
  const fallbackName = useApp((s) => s.agents[agentId]?.agentOf)
  const session = useOthers((s) => (host ? s.sessions[computerKey(host.id)] : undefined))
  const there = useStore((session?.store ?? nothing) as Session['store'], (s) => s.conn.status === 'open')
  const name = host?.name ?? fallbackName
  if (!name) return null
  return (
    <span
      data-testid="agent-of"
      title={t('It runs on that computer, with its sign-in, and works on this folder here')}
      className="flex h-7 min-w-0 shrink items-center gap-1.5 rounded-full px-2 text-sm text-foreground/85"
    >
      <Bot className="size-(--icon-sm) shrink-0 text-muted-foreground" />
      <span className="truncate">{tf('Agent of {}', name)}</span>
      {(!host || !there) && <span className="shrink-0 text-xs text-muted-foreground">{t('Offline')}</span>}
    </span>
  )
}

export function AgentHostChip({ agent, onSwitch }: { agent: Agent; onSwitch: (hostId: string | null) => void }) {
  const isGuest = useBorrow((s) => !!s.on[agent.id])
  const lenders = useLenders()
  const currentHostId = agent.agentHostId ?? null
  const session = useOthers((s) => (currentHostId ? s.sessions[computerKey(currentHostId)] : undefined))
  const connected = useStore((session?.store ?? nothing) as Session['store'], (s) => s.conn.status === 'open')
  useEffect(() => {
    if (!isGuest && currentHostId) followComputers()
  }, [isGuest, currentHostId])

  if (isGuest) return <AgentOfLabel agentId={agent.id} />
  if (!agent.workspaceId || (!lenders.length && !currentHostId)) return null

  const chosen = lenders.find((h) => h.id === currentHostId)
  const currentName = chosen?.name ?? agent.agentOf
  const busy = isRunning(agent)

  return (
    <DropdownMenu onOpenChange={(open) => open && followComputers()}>
      <DropdownMenuTrigger asChild disabled={busy}>
        <button
          type="button"
          disabled={busy}
          aria-label={t('Whose agent')}
          data-testid="agent-host-switch"
          title={
            busy
              ? t('Stop the agent first to switch computer')
              : currentName
                ? t('It runs on that computer, with its sign-in, and works on this folder here')
                : t('Switch which computer runs this conversation')
          }
          className="flex h-7 min-w-0 shrink items-center gap-1.5 rounded-full px-2 text-sm text-foreground/85 transition-colors hover:bg-(--hl) disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Bot className="size-(--icon-sm) shrink-0 text-muted-foreground" />
          <span className="truncate">{currentName ? tf('Agent of {}', currentName) : t('Own agent')}</span>
          {currentHostId && (!chosen || !connected) && (
            <span className="shrink-0 text-xs text-muted-foreground">{t('Offline')}</span>
          )}
          <ChevronDown className="size-(--icon-xs) shrink-0 text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-w-[320px] min-w-[260px]">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t('Whose agent')}</DropdownMenuLabel>
        {[{ id: null as string | null, name: t('This computer') }, ...lenders].map((h) => (
          <DropdownMenuItem
            key={h.id ?? 'mac'}
            onSelect={() => {
              if (h.id !== currentHostId) onSwitch(h.id)
            }}
          >
            <span className="flex-1 truncate">{h.name}</span>
            {h.id === currentHostId && <Check className="size-(--icon-md)" />}
          </DropdownMenuItem>
        ))}
        <p className="px-2.5 pt-1 pb-1.5 text-xs text-muted-foreground">
          {t("Another computer's agent sends what it reads there")}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function LentProviders({ id, children }: { id: string; children: ReactNode }) {
  const host = useAgentsHost(id)
  return <ProvidersOf value={useAgentsOf(host?.id ?? null)}>{children}</ProvidersOf>
}

const NO_HOSTS: HostView[] = []

export function useLenders(): HostView[] {
  const state = useHosts((s) => s.state)
  return !state || onAnotherComputer(state) ? NO_HOSTS : state.lenders
}

const EMPTY = emptySession()
const nothing = { getState: () => EMPTY, getInitialState: () => EMPTY, subscribe: () => () => {} }

export const useTrusted = (host: string | null): boolean =>
  useHosts((s) => !!host && s.state?.lenders.find((h) => h.id === host)?.trusted === true)

export function useAgentsOf(host: string | null): Provider[] | null {
  const session = useOthers((s) => (host ? s.sessions[computerKey(host)] : undefined))
  const providers = useStore((session?.store ?? nothing) as Session['store'], (s) => s.providers)
  const trusted = useTrusted(host)
  return useMemo(() => (host ? (trusted ? trustedAgents(providers) : providers) : null), [host, trusted, providers])
}

export function AgentsOfChip({
  value,
  onChange,
  className,
}: {
  value: string | null
  onChange: (host: string | null) => void
  className: string
}) {
  const lenders = useLenders()
  if (!lenders.length) return null
  const chosen = lenders.find((h) => h.id === value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('Whose agent')} data-testid="agents-of" className={className}>
          <Bot className="size-(--icon-sm) shrink-0 text-muted-foreground" />
          <span className="truncate">{chosen ? tf('Agent of {}', chosen.name) : t('Own agent')}</span>
          <ChevronDown className="size-(--icon-xs) shrink-0 text-muted-foreground/70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-w-[320px] min-w-[260px]">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t('Whose agent')}</DropdownMenuLabel>
        {[{ id: null, name: t('This computer') }, ...lenders].map((h) => (
          <DropdownMenuItem key={h.id ?? 'mac'} onSelect={() => onChange(h.id)}>
            <span className="flex-1 truncate">{h.name}</span>
            {h.id === (chosen?.id ?? null) && <Check className="size-(--icon-md)" />}
          </DropdownMenuItem>
        ))}
        <p className="px-2.5 pt-1 pb-1.5 text-xs text-muted-foreground">
          {t("Another computer's agent sends what it reads there")}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export async function startOn(host: string, folder: string, input: NewAgent): Promise<boolean> {
  const session = useOthers.getState().sessions[computerKey(host)]
  const name = useHosts.getState().state?.lenders.find((h) => h.id === host)?.name ?? ''
  if (session?.client.state.status !== 'open') {
    notify(tf('“{}” is not connected', name), 'error')
    return false
  }
  const place = await api().open(host, folder)
  if (!place.ok) {
    const old = /unknown request/i.test(place.error)
    notify(old ? tf('Update Aries on “{}” first', name) : `${t('Could not start the agent')}: ${place.error}`, 'error')
    return false
  }
  try {
    const payload = await session.client.request(
      'workspace.create.request',
      {
        idempotencyKey: crypto.randomUUID(),
        source: { kind: 'directory', path: place.cwd },
        agent: agentInput(input, place.cwd),
      },
      120_000,
    )
    await refresh()
    openMade(client.admit(host, payload, input.modeId), input)
    return true
  } catch (error) {
    failed(t('Could not start the agent'))(error)
    const made = (await api().list()).find((f) => place.cwd.includes(f.id))
    if (made) void api().close(made.id)
    return false
  }
}

export function BorrowAskDialog() {
  const loose = useBorrow((s) => s.loose)
  const ask = loose[0]
  const more = loose.length - 1
  useEffect(() => {
    if (!ask || document.hasFocus()) return
    const title = tf('The agent of “{}” wants to run a command here', ask.computer)
    void window.aries.notify({
      title,
      body: ask.text.slice(0, 200),
      agentId: '',
      tag: `borrow-${ask.id}`,
      silent: false,
    })
  }, [ask])
  const answer = (value: BorrowAnswer) => {
    if (!ask) return
    useBorrow.setState((s) => ({
      asks: s.asks.filter((a) => a.id !== ask.id),
      loose: s.loose.filter((a) => a.id !== ask.id),
    }))
    void api().answer(ask.id, value)
  }
  return (
    <Dialog open={!!ask} onOpenChange={(open) => !open && answer('no')}>
      <DialogContent
        aria-describedby={undefined}
        data-testid="borrow-ask"
        className="flex flex-col gap-3 sm:max-w-none"
        style={{ width: 'min(520px, 92vw)' }}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {ask && (
          <>
            <DialogHeader>
              <DialogTitle>
                {ask.kind === 'command'
                  ? tf('The agent of “{}” wants to run a command here', ask.computer)
                  : tf('The agent of “{}” wants to read a file that may hold secrets', ask.computer)}
              </DialogTitle>
            </DialogHeader>
            {ask.conversation && <p className="truncate text-sm text-muted-foreground">{ask.conversation}</p>}
            <pre className="selectable scroll-thin max-h-[240px] overflow-auto rounded-lg bg-secondary px-3 py-2.5 font-mono text-sm break-all whitespace-pre-wrap">
              {visible(ask.text)}
            </pre>
            <p className="text-xs break-all text-muted-foreground">
              {tf('In {}', ask.cwd === '.' ? ask.folder : `${ask.folder}/${ask.cwd}`)}
            </p>
            <p className="flex items-center gap-1.5 text-xs text-warning">
              {ask.network ? (
                <Globe className="size-(--icon-sm) shrink-0" />
              ) : (
                <KeyRound className="size-(--icon-sm) shrink-0" />
              )}
              {askWarning(ask)}
            </p>
            {ask.kind === 'command' && !ask.signIn && !ask.outside && (
              <p className="text-xs text-muted-foreground">
                {t('It can change only this folder, and cannot read your other files or use your apps')}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              {more > 0 && <span className="flex-1 text-xs text-muted-foreground">{tf('{} more waiting', more)}</span>}
              <Button variant="secondary" onClick={() => answer('no')}>
                {t('Deny')}
              </Button>
              {ask.kind === 'command' && !ask.network && (
                <Button variant="secondary" onClick={() => answer('always')}>
                  {t('Allow all in this conversation')}
                </Button>
              )}
              <Button onClick={() => answer('once')}>
                <Check />
                {t('Allow')}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
