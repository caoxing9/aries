// What the app's pages keep between visits: the overlays they open (the
// palette, the project dialogs), the service's own config, and each
// provider's diagnostic and sign-in. Loaded on every connect; changed
// through the service and read back from its answers.

import { create } from 'zustand'
import type { Project } from '@/lib/model'
import { client, failed, notify, onConnected, onServiceEvent } from '@/store/app'
import { type Diagnostic, parseDiagnostic } from './records'

type Json = Record<string, unknown>

/** Where a provider's sign-in from here stands. */
export type SignIn =
  | { step: 'starting' }
  | { step: 'open'; url: string; code?: string; paste: boolean }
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
}

export const usePages = create<PagesState>(() => ({
  paletteOpen: false,
  addProject: null,
  projectSettings: null,
  config: null,
  diagnostics: {},
  signIns: {},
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
      value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object' && !Array.isArray(current)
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

/** Asks every provider for its version and sign-in again, and the service for its list. */
export function refreshProviders(ids: string[]): void {
  client.request('refresh_providers_snapshot_request').catch(() => {})
  for (const id of ids) void loadDiagnostic(id)
}

function setSignIn(provider: string, signIn: SignIn | null): void {
  set((s) => {
    const { [provider]: _gone, ...rest } = s.signIns
    return { signIns: signIn ? { ...rest, [provider]: signIn } : rest }
  })
}

/** Signs a provider in through its page in the browser (Codex with ChatGPT, Antigravity with Google). */
export async function signIn(provider: string): Promise<void> {
  setSignIn(provider, { step: 'starting' })
  try {
    const p = await client.request('provider.login.start.request', { provider, device: false }, 60_000)
    const str = (k: string) => (typeof p[k] === 'string' && p[k] ? (p[k] as string) : undefined)
    const url = str('authUrl') ?? str('verificationUrl')
    const paste = p.pasteReply === true
    if (url) {
      setSignIn(provider, { step: 'open', url, code: str('userCode'), paste })
      void window.sophon.openExternal(url)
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
      notify('Signed in')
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
    failed('Could not hand on the sign-in')(error)
  }
}

export function cancelSignIn(provider: string): void {
  client.request('provider.login.cancel.request', { provider }).catch(() => {})
  setSignIn(provider, null)
}

export async function signOut(provider: string): Promise<void> {
  try {
    await client.request('provider.logout.request', { provider }, 60_000)
    notify('Signed out')
    void loadDiagnostic(provider)
  } catch (error) {
    failed('Could not sign out')(error)
  }
}

// ---------------------------------------------------------------------------

onConnected(() => {
  void loadConfig()
})
// Another client changed the providers: the config may have changed with them.
onServiceEvent('providers_snapshot_update', () => {
  if (usePages.getState().config) void loadConfig()
})
