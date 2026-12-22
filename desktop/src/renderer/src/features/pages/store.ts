// What the app's pages keep between visits: the overlays they open (the
// palette, the project dialogs), the service's own config, and each
// provider's diagnostic and sign-in. Loaded on every connect; changed
// through the service and read back from its answers.

import { create } from 'zustand'
import type { Project } from '@aries/core/model'
import { t, tf } from '@/i18n'
import { isMainWindow } from '@/lib/window'
import { client, failed, notify, onConnected, onServiceEvent, useApp } from '@/store/app'
import { type Installs, installsListed, installTold } from '@aries/core/installs'
import { type Diagnostic, parseDiagnostic } from './records'

type Json = Record<string, unknown>

/** Where a provider's sign-in from here stands. */
export type SignIn =
  | { step: 'starting' }
  | {
      step: 'open'
      url: string
      code?: string
      paste: boolean
      /** The Antigravity page shows a code to paste back. */ codeLogin?: boolean
    }
  | { step: 'verifying' }
  | { step: 'done' }
  | { step: 'failed'; error: string }

interface PagesState {
  paletteOpen: boolean
  /** The Add project dialog, and on which of its tabs. */
  addProject: 'open' | 'create' | null
  /** The project whose settings file is open. */
  projectSettings: Project | null
  /** The service's config (`get_daemon_config_request`); null until it answers. */
  config: Json | null
  configError?: string
  diagnostics: Record<string, Diagnostic | 'loading'>
  signIns: Record<string, SignIn>
  /** A local CLI's update, by the program the service runs: how it was installed, its newest version, an update under way or failed. */
  agentUpdates: Record<string, AgentUpdate>
  /** Installing an agent Aries installs itself (Claude Code, Codex), by provider. */
  agentInstalls: Installs
}

export interface AgentUpdate {
  command: string | null
  install: boolean
  latest: string | null
  updating: boolean
  error?: string
}

export const usePages = create<PagesState>(() => ({
  paletteOpen: false,
  addProject: null,
  projectSettings: null,
  config: null,
  diagnostics: {},
  signIns: {},
  agentUpdates: {},
  agentInstalls: {},
}))

const set = usePages.setState

export const openPalette = (open = true): void => set({ paletteOpen: open })
export const openAddProject = (tab: 'open' | 'create' = 'open'): void => set({ addProject: tab })
export const openProjectSettings = (project: Project | null): void => set({ projectSettings: project })

// ---------------------------------------------------------------------------
// The service's config

export async function loadConfig(): Promise<void> {
  try {
    const payload = await client.request('get_daemon_config_request')
    set({ config: (payload.config as Json | undefined) ?? {}, configError: undefined })
  } catch (error) {
    set({ configError: (error as Error).message })
  }
}

/** The value at `/a/b` of the config. */
export function configAt(config: Json | null, pointer: string): unknown {
  let node: unknown = config
  for (const key of pointer.replace(/^\//, '').split('/')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Json)[key]
  }
  return node
}

/** The patch that sets only `pointer` to `value`: the service merges it, so every other key stays. */
export function configPatch(pointer: string, value: unknown): Json {
  const keys = pointer.replace(/^\//, '').split('/')
  const patch: Json = {}
  let node = patch
  keys.forEach((key, i) => {
    if (i === keys.length - 1) node[key] = value
    else node = node[key] = {} as Json
  })
  return patch
}

function merge(target: Json, patch: Json): Json {
  const out: Json = { ...target }
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key]
    out[key] =
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      current &&
      typeof current === 'object' &&
      !Array.isArray(current)
        ? merge(current as Json, value as Json)
        : value
  }
  return out
}

/** Changes the service's config by a patch; shown at once, the service's answer replaces it. */
export async function patchConfig(patch: Json, what = 'Could not save the setting'): Promise<boolean> {
  const before = usePages.getState().config
  if (before && !('removeProviders' in patch)) set({ config: merge(before, patch) })
  try {
    const payload = await client.request('set_daemon_config_request', { config: patch })
    if (payload.config && typeof payload.config === 'object') set({ config: payload.config as Json })
    return true
  } catch (error) {
    set({ config: before })
    failed(what)(error)
    return false
  }
}

export const setConfig = (pointer: string, value: unknown): Promise<boolean> => patchConfig(configPatch(pointer, value))

// ---------------------------------------------------------------------------
// Providers: diagnostics and sign-ins

export async function loadDiagnostic(provider: string): Promise<void> {
  set((s) => ({ diagnostics: { ...s.diagnostics, [provider]: s.diagnostics[provider] ?? 'loading' } }))
  try {
    const payload = await client.request('provider_diagnostic_request', { provider }, 30_000)
    const text = typeof payload.diagnostic === 'string' ? payload.diagnostic : ''
    set((s) => ({ diagnostics: { ...s.diagnostics, [provider]: parseDiagnostic(text) } }))
  } catch (error) {
    set((s) => ({ diagnostics: { ...s.diagnostics, [provider]: { error: (error as Error).message, text: '' } } }))
  }
}

/** Forgets how the last sign-in went (an account just added starts afresh). */
export const clearSignIn = (provider: string): void => setSignIn(provider, null)

/** Asks every provider for its version and sign-in again, the service for its list, and re-checks local CLI updates. */
export function refreshProviders(ids: string[]): void {
  client.request('refresh_providers_snapshot_request', undefined, 60_000).catch(() => {})
  const checked = new Set<string>()
  for (const id of ids) {
    void loadDiagnostic(id).then(() => {
      const d = usePages.getState().diagnostics[id]
      if (d && d !== 'loading' && d.path && !checked.has(d.path)) {
        checked.add(d.path)
        void loadAgentUpdate(d.path, true)
      }
    })
  }
}

/** Has `provider`'s CLI list its models anew (Claude Code's catalog, Antigravity's over ACP). */
export async function refreshProviderModels(provider: string): Promise<boolean> {
  try {
    await client.request('refresh_providers_snapshot_request', { provider }, 60_000)
    void loadDiagnostic(provider)
    notify(t('Models refreshed'))
    return true
  } catch (error) {
    failed(t('Could not refresh models'))(error)
    return false
  }
}

function setSignIn(provider: string, signIn: SignIn | null): void {
  set((s) => {
    const { [provider]: _gone, ...rest } = s.signIns
    return { signIns: signIn ? { ...rest, [provider]: signIn } : rest }
  })
}

/** Signs a provider in through its page in the browser (Codex with ChatGPT, Antigravity with Google). */
export async function signIn(provider: string, device = false): Promise<void> {
  setSignIn(provider, { step: 'starting' })
  try {
    const p = await client.request('provider.login.start.request', { provider, device }, 60_000)
    const str = (k: string) => (typeof p[k] === 'string' && p[k] ? (p[k] as string) : undefined)
    const url = str('authUrl') ?? str('verificationUrl')
    const paste = p.pasteReply === true
    if (url) {
      const code = str('authUrl') ? undefined : str('userCode')
      setSignIn(provider, { step: 'open', url, code, paste, codeLogin: p.codeLogin === true })
      if (!code) void window.aries.openExternal(url)
    } else if (paste) {
      setSignIn(provider, { step: 'verifying' })
    } else {
      setSignIn(provider, { step: 'failed', error: 'No sign-in page was returned' })
      return
    }
    // The sign-in, waited on for as long as a person takes.
    const done = await client.request('provider.login.wait.request', { provider }, 15 * 60_000)
    if (done.success === true) {
      setSignIn(provider, { step: 'done' })
      notify(t('Signed in'))
      void loadDiagnostic(provider)
      setTimeout(() => setSignIn(provider, null), 4000)
    } else {
      const error = typeof done.error === 'string' ? done.error : 'The sign-in did not finish'
      setSignIn(provider, error === 'Canceled' ? null : { step: 'failed', error })
    }
  } catch (error) {
    setSignIn(provider, { step: 'failed', error: (error as Error).message })
  }
}

/** The code or address pasted back from the sign-in page. */
export async function sendSignInReply(provider: string, url: string): Promise<void> {
  try {
    await client.request('provider.login.callback.request', { provider, url })
    setSignIn(provider, { step: 'verifying' })
  } catch (error) {
    failed(t('Could not hand on the sign-in'))(error)
  }
}

export function cancelSignIn(provider: string): void {
  client.request('provider.login.cancel.request', { provider }).catch(() => {})
  setSignIn(provider, null)
}

export async function signOut(provider: string): Promise<void> {
  try {
    await client.request('provider.logout.request', { provider }, 60_000)
    notify(t('Signed out'))
    void loadDiagnostic(provider)
  } catch (error) {
    failed(t('Could not sign out'))(error)
  }
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The agents' CLIs on this Mac: their updates, installing them, and the ones the service does not find

/** Whether the computer connected to is this Mac (a space of it). */
function onThisMac(): boolean {
  const conn = useApp.getState().conn
  return conn.status === 'open' && !!window.aries?.settings && localHost
}
let localHost = true
if (typeof window !== 'undefined' && window.aries?.hosts) {
  const check = () =>
    void window.aries.hosts
      .state()
      .then((st) => {
        localHost = !st.current || st.spaces.some((x) => x.id === st.current)
      })
      .catch(() => {})
  check()
  window.aries.hosts.onEvent((e) => e.type === 'hosts' && check())
}
export const isThisMac = (): boolean => onThisMac()

const agentUpdateGen = new Map<string, number>()
const checkingAgentUpdates = new Map<string, number>()

function bumpAgentUpdateGen(path: string): number {
  const next = (agentUpdateGen.get(path) ?? 0) + 1
  agentUpdateGen.set(path, next)
  return next
}

/** Looks up how the CLI at `path` was installed and its newest version (once a run, or again when `force` is set). */
export async function loadAgentUpdate(path: string, force = false): Promise<void> {
  if (!onThisMac()) return
  const existing = usePages.getState().agentUpdates[path]
  if (existing?.updating) return
  if (!force && existing) return
  const currentGen = agentUpdateGen.get(path) ?? 0
  if (checkingAgentUpdates.get(path) === currentGen && currentGen > 0) return
  const gen = bumpAgentUpdateGen(path)
  checkingAgentUpdates.set(path, gen)
  if (!existing) {
    set((st) => ({
      agentUpdates: { ...st.agentUpdates, [path]: { command: null, install: false, latest: null, updating: false } },
    }))
  }
  try {
    const a = await window.aries.settings.agentCli(path)
    if (agentUpdateGen.get(path) !== gen || usePages.getState().agentUpdates[path]?.updating) return
    set((st) => ({
      agentUpdates: {
        ...st.agentUpdates,
        [path]: {
          ...(st.agentUpdates[path] ?? { updating: false }),
          command: a.command,
          install: !!a.install,
          latest: a.latest,
        },
      },
    }))
  } catch {
    // nothing to offer
  } finally {
    if (checkingAgentUpdates.get(path) === gen) checkingAgentUpdates.delete(path)
  }
}

/** Updates the CLI at `path` the way it was installed, then asks the providers again. */
export async function updateAgent(path: string, providers: string[]): Promise<void> {
  const now = usePages.getState().agentUpdates[path]
  if (!now?.install || now.updating) return
  bumpAgentUpdateGen(path)
  checkingAgentUpdates.delete(path)
  const put = (patch: Partial<AgentUpdate>) =>
    set((st) => ({ agentUpdates: { ...st.agentUpdates, [path]: { ...st.agentUpdates[path], ...patch } } }))
  put({ updating: true, error: undefined })
  let r: { ok: true } | { ok: false; error: string }
  try {
    r = await window.aries.settings.updateAgent(path)
  } catch (error) {
    r = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  put(r.ok ? { updating: false, latest: null } : { updating: false, error: r.error })
  if (r.ok) {
    notify(now.latest ? tf('Updated to {}', now.latest) : t('Updated to the newest version'))
    const shared = Object.entries(usePages.getState().diagnostics)
      .filter(([, d]) => d !== 'loading' && d.path === path)
      .map(([id]) => id)
    refreshProviders([...new Set([...providers, ...shared])])
  }
}

/** Installs an agent's CLI with its own installer, then asks the providers again. */
export async function installAgent(provider: string): Promise<void> {
  if (usePages.getState().agentInstalls[provider]?.running) return
  set((st) => ({ agentInstalls: { ...st.agentInstalls, [provider]: { running: true, startedAt: Date.now() } } }))
  let error: string | undefined
  try {
    // On the host the provider runs on, by its own installer: minutes on a slow line.
    await client.request('provider.install.request', { provider }, 16 * 60_000)
  } catch (e) {
    error = (e as Error).message
  }
  // The service told how it ended already (with its log, when it failed); one that tells nothing is answered here.
  set((st) => {
    const now = st.agentInstalls[provider]
    if (!now?.running) return st
    const next = { ...st.agentInstalls }
    if (error) next[provider] = { running: false, error }
    else delete next[provider]
    return { agentInstalls: next }
  })
  if (!error) refreshProviders([provider])
}

/** Stops the install of a provider's CLI, where it runs. */
export function cancelInstall(provider: string): void {
  client.request('provider.install.cancel.request', { provider }).catch(() => {})
}

onServiceEvent('provider.install.update', (payload) => {
  set((st) => ({ agentInstalls: installTold(st.agentInstalls, payload, Date.now()) }))
})

// An install goes on without this window: what runs is asked on every (re)connect.
onConnected(() => {
  client.request('provider.installs.request').then(
    (payload) => set((st) => ({ agentInstalls: installsListed(st.agentInstalls, payload, Date.now()) })),
    // A service from before it told its installs.
    () => {},
  )
})

const bundledSent = new Set<string>()

/**
 * Claude Code and Codex the service does not find (installed where its
 * `PATH` does not reach, or only inside the Claude and Codex apps): the
 * service is pointed at them, and follows the app's CLI to its updates.
 */
async function useBundledClis(): Promise<void> {
  if (!onThisMac()) return
  const { providers } = useApp.getState()
  const config = usePages.getState().config
  if (!config || !isMainWindow) return
  for (const id of ['claude', 'codex']) {
    const p = providers.find((x) => x.id === id)
    if (!p) continue
    const unavailable = p.enabled && p.status === 'unavailable'
    const command = configAt(config, `/providers/${id}/command`)
    const found = await window.aries.settings.cliPatch(id, unavailable, command).catch(() => null)
    if (!found) continue
    const key = JSON.stringify(found.patch)
    if (bundledSent.has(key)) continue
    bundledSent.add(key)
    if (found.bin)
      notify(
        found.inApp
          ? tf('{} runs from its desktop app: it is not installed on its own', p.label)
          : tf("{} was not on the service's PATH: Aries found it and pointed the service at it", p.label),
      )
    await patchConfig(found.patch)
  }
}

onConnected(() => {
  void loadConfig().then(() => useBundledClis())
})
useApp.subscribe((st, before) => {
  if (st.providers !== before.providers && usePages.getState().config) void useBundledClis()
})
// Another client changed the providers: the config may have changed with them.
onServiceEvent('providers_snapshot_update', () => {
  if (usePages.getState().config) void loadConfig()
})
