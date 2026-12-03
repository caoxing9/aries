import { describe, expect, it } from 'vitest'
import type { Agent, Provider } from '@aries/core/model'
import { signedInProviders } from './onboarding'

const makeProvider = (id: string, overrides: Partial<Provider> = {}): Provider => ({
  id,
  family: id,
  label: id.charAt(0).toUpperCase() + id.slice(1),
  status: 'ready',
  enabled: true,
  signedIn: false,
  models: [],
  modes: [],
  ...overrides,
})

const makeAgent = (id: string, provider: string, overrides: Partial<Agent> = {}): Agent => ({
  id,
  workspaceId: 'w1',
  provider,
  title: id,
  cwd: '/repo',
  status: 'idle',
  modes: [],
  requiresAttention: false,
  archived: false,
  pinned: false,
  lastUserMessageAt: '',
  createdAt: '2026-12-03T00:00:00Z',
  updatedAt: '2026-12-03T00:00:00Z',
  pending: [],
  ...overrides,
})

describe('multi-provider onboarding helpers', () => {
  it('only counts enabled available providers that are actually signed in', () => {
    const providers = [
      makeProvider('claude', { signedIn: true }),
      makeProvider('codex', { signedIn: false }),
      makeProvider('antigravity', { signedIn: true }),
      makeProvider('grok', { status: 'unavailable', signedIn: true }),
    ]
    const ready = signedInProviders(providers, {}, {})
    expect(ready.map((p) => p.id)).toEqual(['claude', 'antigravity'])
  })

  it('prefers live diagnostic login truth over snapshot heuristic and accepts proven usage', () => {
    const providers = [
      makeProvider('claude', { signedIn: true }),
      makeProvider('codex', { signedIn: false }),
      makeProvider('antigravity', { signedIn: false }),
    ]
    const ready = signedInProviders(
      providers,
      {
        claude: { text: '', login: { signedIn: false } },
        codex: { text: '', login: { signedIn: true } },
      },
      {
        a1: makeAgent('a1', 'antigravity'),
      },
    )
    expect(ready.map((p) => p.id)).toEqual(['codex', 'antigravity'])
  })
})
