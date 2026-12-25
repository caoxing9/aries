import { create } from 'zustand'
import { clearAttention, client, notify, openAgentId, useApp } from '@/store/app'
import type { DevicesState, HostsEvent, HostsState, PairingProgress, PairRequest } from '../../../../shared/hosts'
import { followedOf, followOthers, knownLists, ownLists, takeOpening } from './others'

interface Hosts {
  state: HostsState | null
  devices: DevicesState | null
  request: PairRequest | null
  pairing: PairingProgress | null
  linkTick: number
}

export const useHosts = create<Hosts>(() => ({ state: null, devices: null, request: null, pairing: null, linkTick: 0 }))

const api = () => window.aries.hosts

export const onAnotherComputer = (state: HostsState | null): boolean =>
  !!state && state.current !== null && !state.spaces.some((s) => s.id === state.current)

export const NO_SPACES: HostsState['spaces'] = []

export async function refreshHosts(): Promise<void> {
  useHosts.setState({ state: await api().state() })
}

export async function refreshDevices(): Promise<void> {
  useHosts.setState({ devices: await api().devices() })
}

const NO_LISTS = {
  projects: {},
  workspaces: {},
  agents: {},
  boards: {},
  providers: [],
  labelColors: {},
  sidebarGroups: [],
}

let following = false

function startOver(current: string | null): void {
  const before = useHosts.getState().state
  const left = { id: before?.current ?? null, lists: ownLists() }
  const open = takeOpening(current)
  useApp.setState((s) => ({
    ...(knownLists(current) ?? NO_LISTS),
    timelines: open?.agentId
      ? { [open.agentId]: { items: [], hasOlder: false, loading: true, loadingOlder: false } }
      : {},
    drafting: open && !open.agentId ? open.workspaceId : null,
    view: open
      ? { kind: 'workspace', workspaceId: open.workspaceId, ...(open.agentId ? { agentId: open.agentId } : {}) }
      : s.view.kind === 'page'
        ? s.view
        : { kind: 'home' },
  }))
  if (before && before.current !== current) {
    const mark = <T extends { id: string | null }>(h: T) => ({ ...h, current: h.id === current })
    const state = { ...before, current, spaces: before.spaces.map(mark), hosts: before.hosts.map(mark) }
    if (following) followOthers(followedOf(state), left)
    useHosts.setState({ state })
  }
  client.reconnect()
  if (open?.agentId) seenOnceOpen(open.agentId)
}

function seenOnceOpen(agentId: string): void {
  let left = false
  const off = client.onState((conn) => {
    if (conn.status !== 'open') left = true
    else if (left) {
      off()
      if (openAgentId() === agentId) clearAttention(agentId)
    }
  })
}

export function followComputers(): void {
  if (following) return
  following = true
  const follow = (state: HostsState | null) => state && followOthers(followedOf(state))
  follow(useHosts.getState().state)
  useHosts.subscribe((s, before) => {
    if (s.state !== before.state) follow(s.state)
  })
}

function onEvent(e: HostsEvent): void {
  switch (e.type) {
    case 'hosts':
      void refreshHosts()
      break
    case 'devices':
      void refreshDevices()
      useHosts.setState((s) => ({ linkTick: s.linkTick + 1 }))
      break
    case 'switched':
      startOver(e.current)
      void refreshHosts()
      break
    case 'pairRequest':
      useHosts.setState({ request: e.request })
      break
    case 'pairEnded':
      if (useHosts.getState().request?.id === e.id) {
        useHosts.setState({ request: null })
        notify('The pairing request ended')
      }
      break
    case 'deviceConnected':
      notify(`“${e.device}” connected to this Mac`)
      break
    case 'pairing':
      useHosts.setState({ pairing: e.progress })
      if (e.progress.done) {
        useHosts.setState({ pairing: null })
        notify(`Paired with “${e.progress.name}”`)
      }
      break
  }
}

let started = false

export function startHostsClient(): void {
  if (started || !window.aries?.hosts) return
  started = true
  api().onEvent(onEvent)
  void refreshHosts()
  void refreshDevices()
  void api()
    .pendingPairRequest()
    .then((request) => request && useHosts.setState({ request }))
  client.onState((conn) => {
    if (conn.status !== 'connecting') void refreshHosts()
  })
}

export async function answerPairing(allow: boolean, spaceId: string | null): Promise<void> {
  const request = useHosts.getState().request
  useHosts.setState({ request: null })
  if (request) await api().answerPairing(request.id, allow, spaceId)
}
