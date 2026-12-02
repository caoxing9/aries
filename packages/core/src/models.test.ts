import { describe, expect, it } from 'vitest'
import type { Provider } from './model'
import { pickableModels } from './models'

const provider = (id: string, models: Provider['models'] = []): Provider =>
  ({ id, family: id, label: id, enabled: true, status: 'ready', models, modes: [] }) as unknown as Provider

const model = (id: string) => ({ id, label: id, description: '', isDefault: false, thinking: [] })

describe('pickableModels', () => {
  it("is the provider's own list when it has one", () => {
    expect(pickableModels(provider('claude', [model('claude-opus-5-5')])).map((m) => m.id)).toEqual(['claude-opus-5-5'])
  })

  it("offers Claude Code's own names when the computer listed none", () => {
    expect(pickableModels(provider('claude')).map((m) => m.id)).toEqual(['opus', 'sonnet', 'haiku'])
  })

  it('lists nothing it cannot name for another agent', () => {
    expect(pickableModels(provider('codex'))).toEqual([])
  })

  it('puts the model in use first when the list lacks it', () => {
    const list = pickableModels(provider('codex'), 'gpt-5.5')
    expect(list.map((m) => m.id)).toEqual(['gpt-5.5'])
    expect(pickableModels(provider('claude'), 'claude-opus-5-5')[0]).toMatchObject({
      id: 'claude-opus-5-5',
      label: 'Opus 5.5',
    })
    expect(pickableModels(provider('claude'), 'sonnet').map((m) => m.id)).toEqual(['opus', 'sonnet', 'haiku'])
  })
})
