import { describe, expect, it, vi } from 'vitest'
import {
  compactionValue,
  experimentRows,
  experimentSettings,
  habitListStore,
  habitRows,
  visibleHabitSuggestions,
} from './experiments'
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

  it('tracks habit suggestions settings, model groups, deduplication, and habit list store', async () => {
    const providers = [
      ...available('grok', 'claude', 'codex'),
      providerOf({ provider: 'gemini', status: 'unavailable' })!,
    ]
    const rows = experimentRows(providers, {
      habitSuggestions: { enabled: true, provider: 'claude', model: 'claude-haiku-4-5' },
    })
    expect(rows.habits.available).toBe(true)
    expect(rows.habits.enabled).toBe(true)
    expect(rows.habits.provider).toBe('claude')
    expect(rows.habits.model).toBe('claude-haiku-4-5')
    expect(rows.habits.groups.map((g) => g.providerId)).toEqual(['claude', 'codex'])

    const deduped = visibleHabitSuggestions(
      [
        { id: '1', label: 'Review PR', prompt: 'review 代码并提 PR' },
        { id: '2', label: 'Git diff', prompt: '帮我看一下 git diff' },
      ],
      '帮我看一下 git diff',
    )
    expect(deduped.map((s) => s.id)).toEqual(['1'])

    const request = vi
      .fn()
      .mockResolvedValueOnce({
        habits: [{ id: 'h1', summary: '改完代码先 review 再提 PR', createdAt: 1, updatedAt: 1 }],
        analyzing: false,
        lastAnalyzedAt: 10,
        lastError: null,
      })
      .mockResolvedValueOnce({ habits: [], analyzing: false, lastAnalyzedAt: 10, lastError: null })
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
    const habits = habitListStore(client)
    const close = habits.connect()
    await vi.waitFor(() => expect(habits.store.getState().habits).toHaveLength(1))
    habits.remove('h1')
    await vi.waitFor(() => expect(habits.store.getState().habits).toHaveLength(0))
    expect(request).toHaveBeenLastCalledWith('habits/delete', { id: 'h1' })
    event('habits_update', {
      habits: [{ id: 'h2', summary: '先切独立分支再改代码', createdAt: 2, updatedAt: 2 }],
      analyzing: false,
      lastAnalyzedAt: 20,
      lastError: null,
    })
    expect(habits.store.getState().habits.map((h) => h.id)).toEqual(['h2'])
    close()
  })

  it('drives experimentRows and habitRows from capabilities.experiments and overrides legacy defaults', () => {
    const providers = [
      providerOf({
        provider: 'acme',
        family: 'acme',
        label: 'Acme Agent',
        status: 'ready',
        capabilities: {
          experiments: {
            supportsPromptSuggestions: true,
            defaultPromptSuggestions: true,
            supportsBackgroundCompaction: true,
            supportsHabits: true,
          },
        },
      })!,
      providerOf({
        provider: 'claude',
        family: 'claude',
        status: 'ready',
        capabilities: {
          experiments: {
            supportsPromptSuggestions: false,
            defaultPromptSuggestions: false,
            supportsBackgroundCompaction: true,
            supportsHabits: false,
          },
        },
      })!,
      providerOf({
        provider: 'grok',
        family: 'grok',
        label: 'Grok Build',
        status: 'ready',
        capabilities: {
          experiments: {
            supportsPromptSuggestions: false,
            defaultPromptSuggestions: false,
            supportsBackgroundCompaction: false,
            supportsHabits: true,
          },
        },
      })!,
      providerOf({
        provider: 'gemini',
        family: 'gemini',
        status: 'ready',
        capabilities: {
          experiments: {
            supportsPromptSuggestions: true,
            defaultPromptSuggestions: false,
            supportsBackgroundCompaction: false,
            supportsHabits: false,
          },
        },
      })!,
    ]

    const rows = experimentRows(providers, {
      backgroundCompaction: { acme: true, claude: false },
    })
    expect(rows.suggestions).toEqual([
      { family: 'acme', label: 'Acme Agent', enabled: true },
      { family: 'gemini', label: 'Gemini CLI', enabled: false },
    ])
    expect(rows.compaction).toEqual([
      { family: 'acme', label: 'Acme Agent', choice: 'on' },
      { family: 'claude', label: 'Claude Code', choice: 'off' },
    ])
    expect(rows.habits.groups.map((g) => g.providerId)).toEqual(['acme', 'grok'])
    expect(habitRows(providers, {}).groups.map((g) => g.providerId)).toEqual(['acme', 'grok'])

    const overridden = experimentRows(providers, { promptSuggestions: { acme: false, gemini: true } })
    expect(overridden.suggestions.map((r) => [r.family, r.enabled])).toEqual([
      ['acme', false],
      ['gemini', true],
    ])
  })

  it('falls back to legacy family defaults when capabilities.experiments is absent', () => {
    const providers = [
      providerOf({
        provider: 'claude',
        family: 'claude',
        status: 'ready',
        capabilities: { canRewindConversation: true },
      })!,
      providerOf({ provider: 'codex', family: 'codex', status: 'ready' })!,
      providerOf({ provider: 'grok', family: 'grok', label: 'Grok Build', status: 'ready' })!,
      providerOf({ provider: 'dsh', family: 'dsh', label: 'DeepSeek', status: 'ready' })!,
    ]
    const rows = experimentRows(providers, {})
    expect(rows.suggestions).toEqual([
      { family: 'claude', label: 'Claude Code', enabled: true },
      { family: 'codex', label: 'Codex', enabled: false },
      { family: 'grok', label: 'Grok Build', enabled: false },
    ])
    expect(rows.compaction).toEqual([
      { family: 'codex', label: 'Codex', choice: 'inherit' },
      { family: 'grok', label: 'Grok Build', choice: 'inherit' },
    ])
    expect(rows.habits.groups.map((g) => g.providerId)).toEqual(['claude', 'codex'])
  })
})
