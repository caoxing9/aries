import { describe, expect, it } from 'vitest'
import type { Provider } from '@aries/core/model'
import type { NewAgentChoice } from '@/store/app'
import { draftTarget, resolveDefaultMode } from '../composer/controls'
import { shouldSkipHabitMotion } from './HabitSuggestionsBar'
import { initialChoice, ownAgent, trustedAgents } from './pickers'
import { updateSettings } from '@/store/settings'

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

  it('maps cross-provider defaultPermission accurately to each provider native mode', () => {
    const richClaude: Provider = {
      ...claude,
      defaultMode: 'auto',
      modes: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].map(level),
    }
    const richCodex: Provider = {
      ...codex,
      defaultMode: 'auto',
      modes: ['auto', 'read-only', 'plan', 'auto-review', 'full-access'].map(level),
    }
    const richGemini: Provider = {
      ...provider('gemini', ['gemini-2.5-pro'], 'default'),
      modes: ['default', 'autoEdit', 'plan', 'yolo'].map(level),
    }

    expect(resolveDefaultMode(richClaude, 'default')).toBe('auto')
    expect(resolveDefaultMode(richClaude, 'ask')).toBe('default')
    expect(resolveDefaultMode(richClaude, 'edits')).toBe('acceptEdits')
    expect(resolveDefaultMode(richClaude, 'plan')).toBe('plan')
    expect(resolveDefaultMode(richClaude, 'auto')).toBe('auto')
    expect(resolveDefaultMode(richClaude, 'full')).toBe('bypassPermissions')

    expect(resolveDefaultMode(richCodex, 'default')).toBe('auto')
    expect(resolveDefaultMode(richCodex, 'ask')).toBe('read-only')
    expect(resolveDefaultMode(richCodex, 'edits')).toBe('auto')
    expect(resolveDefaultMode(richCodex, 'plan')).toBe('plan')
    expect(resolveDefaultMode(richCodex, 'auto')).toBe('auto-review')
    expect(resolveDefaultMode(richCodex, 'full')).toBe('full-access')

    expect(resolveDefaultMode(richGemini, 'edits')).toBe('autoEdit')
    expect(resolveDefaultMode(richGemini, 'full')).toBe('yolo')

    updateSettings({ defaultPermission: 'full' })
    try {
      expect(initialChoice([richClaude, richCodex], start).modeId).toBe('bypassPermissions')
      expect(initialChoice([richClaude, richCodex], { ...start, provider: 'codex', model: 'gpt-6.2' }).modeId).toBe(
        'full-access',
      )
    } finally {
      updateSettings({ defaultPermission: 'default' })
    }
  })

  it('starts the agent of a computer trusted fully in Bypass, unless Settings name a permission', () => {
    const theirs: Provider = {
      ...claude,
      defaultMode: 'auto',
      modes: ['default', 'plan', 'auto', 'bypassPermissions'].map(level),
    }
    const last = { ...start, modeId: 'auto' }
    expect(initialChoice([theirs], last).modeId).toBe('auto')
    const trusted = trustedAgents([theirs])
    expect(initialChoice(trusted, last, true)).toEqual({ ...last, modeId: 'bypassPermissions' })
    expect(initialChoice(trusted, null, true).modeId).toBe('bypassPermissions')
    const seen: NewAgentChoice[] = []
    draftTarget(last, (v) => seen.push(v), trusted, []).setProvider('claude', 'claude-sonnet-5-5')
    expect(seen[0].modeId).toBe('bypassPermissions')

    updateSettings({ defaultPermission: 'ask' })
    try {
      expect(initialChoice(trusted, last, true).modeId).toBe('default')
    } finally {
      updateSettings({ defaultPermission: 'default' })
    }
  })

  it('honors data-motion="reduced" and document.hidden in HabitSuggestionsBar', () => {
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    let hidden = false
    const dataset: Record<string, string | undefined> = {}
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        get hidden() {
          return hidden
        },
        documentElement: { dataset },
      },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { matchMedia: () => ({ matches: false }) },
    })
    try {
      expect(shouldSkipHabitMotion()).toBe(false)
      dataset.motion = 'reduced'
      expect(shouldSkipHabitMotion()).toBe(true)
      dataset.motion = undefined
      hidden = true
      expect(shouldSkipHabitMotion()).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWin })
    }
  })
})
