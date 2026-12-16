import { describe, expect, it, vi } from 'vitest'
import { compactionValue, experimentRows, experimentSettings } from './experiments'
import type { EventListener, ServiceClient } from './client'
import { providerOf, type Provider } from './model'

function available(...ids: string[]): Provider[] {
  return ids.map((provider) => providerOf({ provider, status: 'ready' })!)
}

describe('Experimental features', () => {
  it('offers settings once per supported family and preserves current defaults', () => {
    const providers = [
      ...available('grok', 'gemini', 'claude', 'antigravity'),
      providerOf({ provider: 'work', family: 'codex', status: 'ready' })!,
      ...available('codex'),
    ]
    const rows = experimentRows(providers, {})
    expect(rows.suggestions.map((r) => [r.family, r.enabled])).toEqual([
      ['claude', true],
      ['codex', false],
      ['grok', false],
    ])
    expect(rows.compaction.map((r) => [r.family, r.choice])).toEqual([
      ['codex', 'inherit'],
      ['grok', 'inherit'],
    ])
  })

  it('keeps off distinct from following the provider and skips unavailable agents', () => {
    const providers = [
      ...available('codex'),
      providerOf({ provider: 'grok', status: 'unavailable' })!,
      providerOf({ provider: 'claude', enabled: false })!,
    ]
    for (const choice of ['on', 'off', 'inherit'] as const) {
      const rows = experimentRows(providers, {
        backgroundCompaction: { codex: compactionValue(choice) },
        promptSuggestions: { codex: true },
      })
      expect(rows.compaction.map((r) => r.choice)).toEqual([choice])
      expect(rows.suggestions.map((r) => r.enabled)).toEqual([true])
    }
  })

  it('accepts updates from another device and leaves the last good value on a failed save', async () => {
    const request = vi.fn().mockResolvedValueOnce({ experiments: null }).mockRejectedValueOnce(new Error('offline'))
    let event: EventListener = () => {}
    const client = {
      request,
      onState: (listener) => {
        listener({ status: 'open', hostname: 'Mac', version: '1' })
        return () => {}
      },
      onEvent: (listener) => {
        event = listener
        return () => {}
      },
    } satisfies Pick<ServiceClient, 'onEvent' | 'onState' | 'request'>
    const settings = experimentSettings(client)
    const close = settings.connect()
    await vi.waitFor(() => expect(settings.store.getState().values).toEqual({}))
    const experiments = { promptSuggestions: { codex: true } }
    event('experiments_update', { experiments })
    settings.set({ experiment: 'backgroundCompaction', family: 'codex', value: null })
    await vi.waitFor(() => expect(settings.store.getState().error).toBe('offline'))
    expect(request).toHaveBeenLastCalledWith('experiments.set.request', {
      experiment: 'backgroundCompaction',
      family: 'codex',
      value: null,
    })
    expect(settings.store.getState().values).toEqual(experiments)
    close()
  })
})
