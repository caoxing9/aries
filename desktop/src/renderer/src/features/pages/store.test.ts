import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const requestMock = vi.fn()
const agentCliMock = vi.fn()
const updateAgentMock = vi.fn()

vi.mock('@/store/app', () => ({
  client: { request: (...args: unknown[]) => requestMock(...args) },
  failed: () => () => {},
  notify: () => {},
  onConnected: () => () => {},
  onServiceEvent: () => () => {},
  useApp: Object.assign(() => ({}), {
    getState: () => ({ conn: { status: 'open' }, providers: [] }),
    subscribe: () => () => {},
  }),
}))

vi.mock('@/lib/window', () => ({ isMainWindow: true }))

const flush = () => new Promise<void>((r) => setTimeout(r, 0))

const diagnosticText = (name: string, binary: string, version: string) =>
  `${name}\n  Binary: ${binary}\n  Version: ${version}`

const { loadAgentUpdate, refreshProviders, updateAgent, usePages } = await import('./store')

beforeEach(() => {
  requestMock.mockReset()
  agentCliMock.mockReset()
  updateAgentMock.mockReset()
  vi.stubGlobal('window', {
    aries: {
      settings: {
        agentCli: (...args: unknown[]) => agentCliMock(...args),
        updateAgent: (...args: unknown[]) => updateAgentMock(...args),
      },
    },
  })
  usePages.setState({
    diagnostics: {},
    agentUpdates: {},
    agentInstalls: {},
    signIns: {},
    config: null,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pages store CLI update checks and updates', () => {
  it('does not let an in-flight refresh erase an update failure that completes first', async () => {
    const path = '/Users/me/.local/bin/agy'
    usePages.setState({
      agentUpdates: {
        [path]: { command: 'agy update', install: true, latest: '1.5.27', updating: false },
      },
    })

    const refreshCheck = deferred<{ install: { kind: string } | null; command: string | null; latest: string | null }>()
    agentCliMock.mockReturnValueOnce(refreshCheck.promise)
    updateAgentMock.mockResolvedValueOnce({ ok: false, error: 'permission denied' })

    const refreshPromise = loadAgentUpdate(path, true)
    await updateAgent(path, ['antigravity'])

    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      error: 'permission denied',
    })

    refreshCheck.resolve({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.28' })
    await refreshPromise

    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      error: 'permission denied',
      latest: '1.5.27',
    })
  })

  it('invalidates a pre-update refresh on success, runs a post-update check, and refreshes sibling providers sharing the binary', async () => {
    const path = '/Users/me/.local/bin/agy'
    usePages.setState({
      diagnostics: {
        antigravity: { path, version: '1.5.25', text: '' },
        parker: { path, version: '1.5.25', text: '' },
      },
      agentUpdates: {
        [path]: { command: 'agy update', install: true, latest: '1.5.27', updating: false },
      },
    })

    const staleCheck = deferred<{ install: { kind: string } | null; command: string | null; latest: string | null }>()
    const freshCheck = deferred<{ install: { kind: string } | null; command: string | null; latest: string | null }>()
    agentCliMock.mockReturnValueOnce(staleCheck.promise).mockReturnValueOnce(freshCheck.promise)
    updateAgentMock.mockResolvedValueOnce({ ok: true })
    requestMock.mockImplementation(async (method: string, params?: { provider?: string }) => {
      if (method === 'provider_diagnostic_request') {
        return { diagnostic: diagnosticText(params?.provider ?? 'Antigravity CLI', path, '1.5.27') }
      }
      return {}
    })

    const stalePromise = loadAgentUpdate(path, true)
    await updateAgent(path, ['antigravity'])
    await flush()

    // Both providers sharing the binary had their diagnostics refreshed, and the post-update check started despite staleCheck still pending.
    expect(usePages.getState().diagnostics.antigravity).toMatchObject({ path, version: '1.5.27' })
    expect(usePages.getState().diagnostics.parker).toMatchObject({ path, version: '1.5.27' })
    expect(agentCliMock).toHaveBeenCalledTimes(2)

    // Stale pre-update check resolves AFTER post-update check started: must be ignored.
    freshCheck.resolve({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.27' })
    await flush()
    staleCheck.resolve({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.26' })
    await stalePromise
    await flush()

    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      latest: '1.5.27',
    })
  })

  it('recovers cleanly when the updateAgent IPC promise rejects so retries still work', async () => {
    const path = '/Users/me/.local/bin/agy'
    usePages.setState({
      agentUpdates: {
        [path]: { command: 'agy update', install: true, latest: '1.5.27', updating: false },
      },
    })

    updateAgentMock.mockRejectedValueOnce(new Error('IPC channel closed'))
    await updateAgent(path, ['antigravity'])

    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      error: 'IPC channel closed',
    })

    // User can retry and forced checks are not stuck behind `updating: true`.
    agentCliMock.mockResolvedValueOnce({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.28' })
    await loadAgentUpdate(path, true)
    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      latest: '1.5.28',
      error: 'IPC channel closed',
    })

    updateAgentMock.mockResolvedValueOnce({ ok: true })
    requestMock.mockResolvedValue({ diagnostic: diagnosticText('Antigravity CLI', path, '1.5.28') })
    agentCliMock.mockResolvedValueOnce({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.28' })
    await updateAgent(path, ['antigravity'])
    await flush()

    expect(usePages.getState().agentUpdates[path]?.updating).toBe(false)
    expect(usePages.getState().agentUpdates[path]?.error).toBeUndefined()
  })

  it('starts update checks as each diagnostic resolves without waiting on a slow provider, deduplicating shared binaries', async () => {
    const agyPath = '/Users/me/.local/bin/agy'
    const slowDiag = deferred<{ diagnostic: string }>()

    requestMock.mockImplementation((method: string, params?: { provider?: string }) => {
      if (method === 'provider_diagnostic_request') {
        if (params?.provider === 'codex') return slowDiag.promise
        return Promise.resolve({ diagnostic: diagnosticText('Antigravity CLI', agyPath, '1.5.25') })
      }
      return Promise.resolve({})
    })
    agentCliMock.mockResolvedValue({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.27' })

    refreshProviders(['antigravity', 'parker', 'codex'])
    await flush()

    // Shared `agy` binary checked once immediately, even while `codex` diagnostic is still pending.
    expect(agentCliMock).toHaveBeenCalledTimes(1)
    expect(agentCliMock).toHaveBeenCalledWith(agyPath)
    expect(usePages.getState().agentUpdates[agyPath]?.latest).toBe('1.5.27')

    slowDiag.resolve({ diagnostic: diagnosticText('Codex', '/opt/homebrew/bin/codex', '0.171.0') })
    await flush()
    expect(agentCliMock).toHaveBeenCalledTimes(2)
    expect(agentCliMock).toHaveBeenLastCalledWith('/opt/homebrew/bin/codex')
  })
})
