import * as SecureStore from 'expo-secure-store'
import { create } from 'zustand'
import { parsePairingLink } from '@aries/bridge/links'
import { earliestHostsFile, movedEarlier } from './earlier'

export interface Host {
  id: string
  name: string
  url: string
  password?: string
  named?: boolean
  p2p?: { id: string; relay: string | null }
  relayOffer?: string | null
  dictates?: boolean
}

interface HostsState {
  hosts: Host[]
  current: string | null
  all: boolean
  ready: boolean
}

const KEY = 'aries.hosts'

export const useHosts = create<HostsState>(() => ({ hosts: [], current: null, all: true, ready: false }))

async function earlierApp(): Promise<Partial<HostsState> | null> {
  try {
    const file = earliestHostsFile()
    if (!file.exists) return null
    const v = JSON.parse(await file.text()) as {
      current?: string | null
      hosts?: { id?: string; name?: string; url?: string; password?: string | null }[]
    }
    const hosts: Host[] = (v.hosts ?? []).flatMap((h) =>
      h.id && h.url
        ? [
            {
              id: h.id,
              url: h.url,
              name: h.name || nameOf(h.url),
              ...(h.password ? { password: h.password } : {}),
              ...(h.name ? { named: true } : {}),
            },
          ]
        : [],
    )
    return hosts.length ? { hosts, current: v.current ?? hosts[0].id } : null
  } catch {
    return null
  }
}

export async function loadHosts(): Promise<void> {
  try {
    await movedEarlier()
    const saved = await SecureStore.getItemAsync(KEY)
    const parsed = saved ? (JSON.parse(saved) as Partial<HostsState>) : ((await earlierApp()) ?? {})
    const hosts = Array.isArray(parsed.hosts) ? parsed.hosts : []
    const current = hosts.some((h) => h.id === parsed.current) ? (parsed.current ?? null) : (hosts[0]?.id ?? null)
    useHosts.setState({ hosts, current, all: parsed.all !== false, ready: true })
    if (!saved && hosts.length) save()
  } catch {
    useHosts.setState({ ready: true })
  }
}

function save(): void {
  const { hosts, current, all } = useHosts.getState()
  SecureStore.setItemAsync(KEY, JSON.stringify({ hosts, current, all })).catch((error: Error) =>
    console.warn('Could not keep the hosts', error.message),
  )
}

export function nameOf(url: string): string {
  const link = parsePairingLink(url)
  if (link?.name) return link.name
  if (link?.lan) return link.lan.addrs.split(',')[0] ?? 'My computer'
  return url.replace(/^wss?:\/\//, '').replace(/\/ws$/, '')
}

function idOf(url: string): string {
  const link = parsePairingLink(url)
  return link?.relay?.serverId ?? link?.lan?.addrs ?? url
}

export function addHost(url: string, password?: string, name?: string): Host {
  const id = idOf(url)
  const named = !!name?.trim()
  const host: Host = {
    id,
    url,
    name: name?.trim() || nameOf(url),
    ...(password ? { password } : {}),
    ...(named ? { named } : {}),
  }
  useHosts.setState((s) => ({ hosts: [...s.hosts.filter((h) => h.id !== id), host], current: id }))
  save()
  return host
}

export function switchHost(id: string | null): void {
  useHosts.setState({ current: id })
  save()
}

export function showAllHosts(all: boolean): void {
  useHosts.setState({ all })
  save()
}

export const allShown = (s: HostsState): boolean => s.all && s.hosts.length > 1

export function renameHost(id: string, name: string): void {
  useHosts.setState((s) => ({
    hosts: s.hosts.map((h) => (h.id === id ? { ...h, name: name.trim() || h.name, named: true } : h)),
  }))
  save()
}

export function learnHostName(id: string, hostname: string): void {
  const host = useHosts.getState().hosts.find((h) => h.id === id)
  if (!host || host.named || !hostname || host.name === hostname) return
  useHosts.setState((s) => ({ hosts: s.hosts.map((h) => (h.id === id ? { ...h, name: hostname } : h)) }))
  save()
}

export function learnHostP2p(id: string, p2pId: string, relay: string | null, offer?: string | null): void {
  const host = useHosts.getState().hosts.find((h) => h.id === id)
  if (!host) return
  const sameP2p = host.p2p?.id === p2pId && host.p2p.relay === relay
  const sameOffer = offer === undefined || host.relayOffer === offer
  if (sameP2p && sameOffer) return
  useHosts.setState((s) => ({
    hosts: s.hosts.map((h) =>
      h.id === id ? { ...h, p2p: { id: p2pId, relay }, ...(offer === undefined ? {} : { relayOffer: offer }) } : h,
    ),
  }))
  save()
}

export function learnHostDictates(id: string, dictates: boolean): void {
  const host = useHosts.getState().hosts.find((h) => h.id === id)
  if (!host || !!host.dictates === dictates) return
  useHosts.setState((s) => ({ hosts: s.hosts.map((h) => (h.id === id ? { ...h, dictates } : h)) }))
  save()
}

export function removeHost(id: string): void {
  useHosts.setState((s) => {
    const hosts = s.hosts.filter((h) => h.id !== id)
    return { hosts, current: s.current === id ? (hosts[0]?.id ?? null) : s.current }
  })
  save()
}

export const currentHost = (): Host | undefined => {
  const { hosts, current } = useHosts.getState()
  return hosts.find((h) => h.id === current)
}
