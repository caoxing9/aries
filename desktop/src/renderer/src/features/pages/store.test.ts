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

vi.mock('@/store/app', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/store/app')>()
  return {
    ...actual,
    client: Object.assign(Object.create(Object.getPrototypeOf(actual.client)), actual.client, {
      request: (...args: unknown[]) => requestMock(...args),
    }),
    failed: () => () => {},
    notify: () => {},
    onConnected: () => () => {},
    onServiceEvent: () => () => {},
  }
})

const flush = () => new Promise<void>((r) => setTimeout(r, 0))

const diagnosticText = (name: string, binary: string, version: string) =>
  `${name}\n  Binary: ${binary}\n  Version: ${version}`

const { useApp } = await import('@/store/app')
const { useHosts } = await import('../hosts/store')
const { loadAgentUpdate, refreshProviders, updateAgent, usePages } = await import('./store')

beforeEach(() => {
  requestMock.mockReset()
  useApp.setState({ conn: { status: 'open', hostname: 'local', version: '1.0.0' }, providers: [] })
  useHosts.setState({ state: null })
  vi.stubGlobal('window', {
    aries: {
      settings: {},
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
    requestMock.mockImplementation((method: string) => {
      if (method === 'provider.cli.inspect.request') return refreshCheck.promise
      if (method === 'provider.cli.update.request') return Promise.resolve({ ok: false, error: 'permission denied' })
      return Promise.resolve({})
    })

    const refreshPromise = loadAgentUpdate(path, true)
    await updateAgent(path, ['antigravity'])

    expect(requestMock).toHaveBeenCalledWith('provider.cli.inspect.request', { path }, 40_000)
    expect(requestMock).toHaveBeenCalledWith('provider.cli.update.request', { path }, 610_000)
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
    let inspectCalls = 0
    requestMock.mockImplementation((method: string, params?: { provider?: string }) => {
      if (method === 'provider.cli.inspect.request') {
        inspectCalls += 1
        return inspectCalls === 1 ? staleCheck.promise : freshCheck.promise
      }
      if (method === 'provider.cli.update.request') {
        return Promise.resolve({ ok: true })
      }
      if (method === 'provider_diagnostic_request') {
        return Promise.resolve({ diagnostic: diagnosticText(params?.provider ?? 'Antigravity CLI', path, '1.5.27') })
      }
      return Promise.resolve({})
    })

    const stalePromise = loadAgentUpdate(path, true)
    await updateAgent(path, ['antigravity'])
    await flush()

    expect(requestMock).toHaveBeenCalledWith('provider.cli.update.request', { path }, 610_000)
    expect(usePages.getState().diagnostics.antigravity).toMatchObject({ path, version: '1.5.27' })
    expect(usePages.getState().diagnostics.parker).toMatchObject({ path, version: '1.5.27' })
    expect(inspectCalls).toBe(2)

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

  it('recovers cleanly when the CLI update RPC rejects so retries still work', async () => {
    const path = '/Users/me/.local/bin/agy'
    usePages.setState({
      agentUpdates: {
        [path]: { command: 'agy update', install: true, latest: '1.5.27', updating: false },
      },
    })

    let updateCalls = 0
    requestMock.mockImplementation((method: string) => {
      if (method === 'provider.cli.update.request') {
        updateCalls += 1
        if (updateCalls === 1) return Promise.reject(new Error('RPC disconnected'))
        return Promise.resolve({ ok: true })
      }
      if (method === 'provider.cli.inspect.request') {
        return Promise.resolve({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.28' })
      }
      if (method === 'provider_diagnostic_request') {
        return Promise.resolve({ diagnostic: diagnosticText('Antigravity CLI', path, '1.5.28') })
      }
      return Promise.resolve({})
    })

    await updateAgent(path, ['antigravity'])

    expect(requestMock).toHaveBeenCalledWith('provider.cli.update.request', { path }, 610_000)
    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      error: 'RPC disconnected',
    })

    await loadAgentUpdate(path, true)
    expect(usePages.getState().agentUpdates[path]).toMatchObject({
      updating: false,
      latest: '1.5.28',
      error: 'RPC disconnected',
    })

    await updateAgent(path, ['antigravity'])
    await flush()

    expect(usePages.getState().agentUpdates[path]?.updating).toBe(false)
    expect(usePages.getState().agentUpdates[path]?.error).toBeUndefined()
  })

  it('starts update checks as each diagnostic resolves without waiting on a slow provider, deduplicating shared binaries', async () => {
    const agyPath = '/Users/me/.local/bin/agy'
    const slowDiag = deferred<{ diagnostic: string }>()
    const inspected: string[] = []

    requestMock.mockImplementation((method: string, params?: { provider?: string; path?: string }) => {
      if (method === 'provider_diagnostic_request') {
        if (params?.provider === 'codex') return slowDiag.promise
        return Promise.resolve({ diagnostic: diagnosticText('Antigravity CLI', agyPath, '1.5.25') })
      }
      if (method === 'provider.cli.inspect.request') {
        if (params?.path) inspected.push(params.path)
        return Promise.resolve({ install: { kind: 'agy-native' }, command: 'agy update', latest: '1.5.27' })
      }
      return Promise.resolve({})
    })

    refreshProviders(['antigravity', 'parker', 'codex'])
    await flush()

    expect(inspected).toEqual([agyPath])
    expect(usePages.getState().agentUpdates[agyPath]?.latest).toBe('1.5.27')

    slowDiag.resolve({ diagnostic: diagnosticText('Codex', '/opt/homebrew/bin/codex', '0.171.0') })
    await flush()
    expect(inspected).toEqual([agyPath, '/opt/homebrew/bin/codex'])
  })

  it('clears agentUpdates and skips CLI inspect/update when switching to a remote host', async () => {
    const path = '/Users/me/.local/bin/agy'
    usePages.setState({
      agentUpdates: {
        [path]: { command: 'agy update', install: true, latest: '1.5.27', updating: false },
      },
    })

    useHosts.setState({
      state: {
        current: 'remote-mac',
        via: 'relay',
        error: null,
        computer: 'This Mac',
        localService: true,
        spaces: [{ id: null, name: 'This Mac', kind: 'mac', detail: '', named: false, current: false }],
        hosts: [{ id: 'remote-mac', name: 'Office Mac', kind: 'paired', detail: '', current: true, trusted: true }],
        lenders: [],
      },
    })

    expect(usePages.getState().agentUpdates).toEqual({})

    await loadAgentUpdate(path, true)
    await updateAgent(path, ['antigravity'])
    expect(requestMock).not.toHaveBeenCalled()
  })
})
