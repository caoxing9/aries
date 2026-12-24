// The computers this phone is paired with: each a pairing link (or an
// address and its password), kept in the Keychain / Keystore, and which
// one is in use.

import * as SecureStore from 'expo-secure-store'
import { create } from 'zustand'
import { parsePairingLink } from '@aries/bridge/links'
import { earliestHostsFile, movedEarlier } from './earlier'

export interface Host {
  id: string
  /** As the person named it, else the computer's own name from its pairing link. */
  name: string
  /** A pairing link (`aries://pair?…`), or an address (`host:port`, `ws://…`). */
  url: string
  /** For an address: the service's password. */
  password?: string
  /** The person named it: the computer's own name does not replace it. */
  named?: boolean
  /**
   * How its bridge is reached peer to peer, as the bridge last said
   * (`aries_bridge_p2p`): newer than the pairing link's, which it is added
   * to when connecting. Kept apart so that learning it does not reconnect.
   */
  p2p?: { id: string; relay: string | null }
  /**
   * Its bridge's place at the relay, as the bridge last said
   * (`aries_bridge_p2p`'s `offer`; `null`: it has none): newer than the
   * pairing link's, put in its place when connecting. Kept apart as `p2p` is.
   */
  relayOffer?: string | null
  /** Whether its Aries writes what is said (`speech/*`), as it last answered: an older one does not. */
  dictates?: boolean
}

interface HostsState {
  hosts: Host[]
  /** The host in use; none, the pairing screen. */
  current: string | null
  /** The conversations of every computer in one list, not of the one in use alone. */
  all: boolean
  /** Read from the Keychain yet. */
  ready: boolean
}

const KEY = 'aries.hosts'

export const useHosts = create<HostsState>(() => ({ hosts: [], current: null, all: true, ready: false }))

/**
 * The computers the earlier phone app (Rust, the same bundle id) had
 * paired, from its `hosts.json`: kept, so that updating to this app does
 * not ask to pair again.
 */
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

/** Reads the saved hosts (once, at launch); the first time, the earlier app's. */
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

/** The computer's name a pairing link carries, else its address. */
export function nameOf(url: string): string {
  const link = parsePairingLink(url)
  if (link?.name) return link.name
  if (link?.lan) return link.lan.addrs.split(',')[0] ?? 'My computer'
  return url.replace(/^wss?:\/\//, '').replace(/\/ws$/, '')
}

/** A stable id for a host: its LAN key or relay id, else its address. */
function idOf(url: string): string {
  const link = parsePairingLink(url)
  return link?.relay?.serverId ?? link?.lan?.addrs ?? url
}

/** Adds a host (or updates the one with the same id) and uses it. */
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

/** Every computer's conversations in one list, or those of the one in use. */
export function showAllHosts(all: boolean): void {
  useHosts.setState({ all })
  save()
}

/** Whether the lists show every computer's conversations: asked for, and there are several. */
export const allShown = (s: HostsState): boolean => s.all && s.hosts.length > 1

export function renameHost(id: string, name: string): void {
  useHosts.setState((s) => ({
    hosts: s.hosts.map((h) => (h.id === id ? { ...h, name: name.trim() || h.name, named: true } : h)),
  }))
  save()
}

/** The computer's own name, as its service says it, for a host the person did not name. */
export function learnHostName(id: string, hostname: string): void {
  const host = useHosts.getState().hosts.find((h) => h.id === id)
  if (!host || host.named || !hostname || host.name === hostname) return
  useHosts.setState((s) => ({ hosts: s.hosts.map((h) => (h.id === id ? { ...h, name: hostname } : h)) }))
  save()
}

/** How the host's bridge is reached peer to peer, as it says. */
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

/** Whether the host's Aries dictates, as it answered when connected to. */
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
