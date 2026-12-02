// A new conversation's agent and model stay together.
import { describe, expect, it } from 'vitest'
import type { Provider } from '@aries/core/model'
import type { NewAgentChoice } from '@/store/app'
import { draftTarget } from '../composer/controls'
import { ownAgent } from './pickers'

const level = (id: string) => ({ id, label: id, description: '' })
const provider = (id: string, models: string[], mode: string): Provider => ({
  id,
  label: id,
  status: 'ready',
  enabled: true,
  models: models.map((m, i) => ({
    id: m,
    label: m,
    description: '',
    isDefault: i === 0,
    thinking: [level(`${id}-low`), level(`${id}-high`)],
    defaultThinking: `${id}-high`,
  })),
  modes: [level(`${id}-mode`)],
  defaultMode: mode,
})
const claude = provider('claude', ['claude-opus-5-5', 'claude-sonnet-5-5'], 'default')
const codex = provider('codex', ['gpt-6.2', 'gpt-6.2-sol'], 'auto')
const providers = [claude, codex]
const start: NewAgentChoice = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinkingId: 'claude-high',
  modeId: 'default',
}

describe('a draft', () => {
  it("switches the agent and the model in one change (the picker's target is the render's)", () => {
    const seen: NewAgentChoice[] = []
    const target = draftTarget(start, (v) => seen.push(v), providers, [])
    target.setProvider('codex', 'gpt-6.2-sol')
    expect(seen).toEqual([{ provider: 'codex', model: 'gpt-6.2-sol', thinkingId: 'codex-high', modeId: 'auto' }])
  })

  it("takes the agent's default model when none is given", () => {
    const seen: NewAgentChoice[] = []
    draftTarget(start, (v) => seen.push(v), providers, []).setProvider('codex')
    expect(seen[0]).toMatchObject({ provider: 'codex', model: 'gpt-6.2' })
  })

  it('keeps a model of its own agent', () => {
    expect(ownAgent(providers, start)).toBe(start)
    const custom = { ...start, model: 'claude-opus-5-5[1m]' }
    expect(ownAgent(providers, custom)).toBe(custom)
  })

  it('puts a saved model of another agent back under that agent', () => {
    expect(ownAgent(providers, { ...start, model: 'gpt-6.2-sol' })).toEqual({
      provider: 'codex',
      model: 'gpt-6.2-sol',
      thinkingId: 'codex-high',
      modeId: 'auto',
    })
  })
})
