// What the Devices & hosts page shows, kept fresh from the main process:
// the hosts this app connects to, the devices that reach this Mac, a phone
// asking to pair, pairing with a computer nearby.

import { create } from 'zustand'
import { client, notify, useApp } from '@/store/app'
import type { DevicesState, HostsEvent, HostsState, PairingProgress, PairRequest } from '../../../../shared/hosts'

interface Hosts {
  state: HostsState | null
  devices: DevicesState | null
  /** A phone on this network asking to pair, waiting on someone here. */
  request: PairRequest | null
  /** Pairing with a computer nearby, while it goes. */
  pairing: PairingProgress | null
  /** Bumped when what a pairing link carries changed (the relay): the QR code is made again. */
  linkTick: number
}

export const useHosts = create<Hosts>(() => ({ state: null, devices: null, request: null, pairing: null, linkTick: 0 }))

const api = () => window.aries.hosts

/** Connected to another computer (a space is this one's): its files are not here. */
export const onAnotherComputer = (state: HostsState | null): boolean =>
  !!state && state.current !== null && !state.spaces.some((s) => s.id === state.current)

/** The same empty list each time: a selector's new `[]` would render forever. */
export const NO_SPACES: HostsState['spaces'] = []

export async function refreshHosts(): Promise<void> {
  useHosts.setState({ state: await api().state() })
}

export async function refreshDevices(): Promise<void> {
  useHosts.setState({ devices: await api().devices() })
}

/** The page starts over on another host: its lists go, then the client reconnects there. */
function startOver(): void {
  useApp.setState((s) => ({
    projects: {},
    workspaces: {},
    agents: {},
    providers: [],
    timelines: {},
    drafting: null,
    view: s.view.kind === 'page' ? s.view : { kind: 'home' },
  }))
  client.reconnect()
}

function onEvent(e: HostsEvent): void {
  switch (e.type) {
    case 'hosts':
      void refreshHosts()
      break
    case 'devices':
      void refreshDevices()
      // A revoke-all changes the QR code's token.
      useHosts.setState((s) => ({ linkTick: s.linkTick + 1 }))
      break
    case 'switched':
      startOver()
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
  // A request that came before the page was there.
  void api()
    .pendingPairRequest()
    .then((request) => request && useHosts.setState({ request }))
  // A host that could not be reached says why on the page.
  client.onState((conn) => {
    if (conn.status !== 'connecting') void refreshHosts()
  })
}

export async function answerPairing(allow: boolean, spaceId: string | null): Promise<void> {
  const request = useHosts.getState().request
  useHosts.setState({ request: null })
  if (request) await api().answerPairing(request.id, allow, spaceId)
}
