import { describe, expect, it } from 'vitest'
import { type Model, type Provider, providerDefaultModel } from './model'
import {
  filterMentionableProviders,
  formatModelDisplay,
  inferMentionIsolation,
  modelDisplayParts,
  modelMentionPath,
  modelShortLabel,
  orderedModelsOf,
  parseLeadingModelMentions,
  parseModelMentionPath,
  splitModelMentions,
} from './mentions'

const makeModel = (id: string, label: string, isDefault = false): Model => ({
  id,
  label,
  description: '',
  isDefault,
  thinking: [],
})

const makeProvider = (id: string, label: string, models: Model[], signedIn = true): Provider => ({
  id,
  family: id,
  label,
  status: 'ready',
  signedIn,
  enabled: true,
  models,
  defaultMode: 'auto',
  modes: [],
})

const providers: Provider[] = [
  makeProvider('claude', 'Claude Code', [
    makeModel('claude-opus-4-6', 'Opus 4.6'),
    makeModel('claude-sonnet-4-6', 'Sonnet 4.6', true),
  ]),
  makeProvider('codex', 'Codex', [
    makeModel('gpt-5.3-codex', 'GPT-5.3 Codex'),
    makeModel('gpt-5.4', 'GPT-5.4', true),
    makeModel('o4-mini', 'o4-mini'),
  ]),
  makeProvider('gemini', 'Gemini', [
    makeModel('gemini-2.5-pro', 'Gemini 2.5 Pro', true),
    makeModel('gemini-2.5-flash', 'Gemini 2.5 Flash'),
  ]),
]

describe('filterMentionableProviders', () => {
  it('returns nothing when fewer than 2 ready providers exist', () => {
    expect(filterMentionableProviders([providers[0]], 'claude', '')).toEqual([])
  })

  it('lists all ready providers with other signed-in providers first and puts each default model first', () => {
    const all = filterMentionableProviders(providers, 'claude', '')
    expect(all.map((m) => m.provider.id)).toEqual(['codex', 'gemini', 'claude'])
    // Default model is always placed first so pressing Enter picks the 1st model.
    expect(all[0].models.map((m) => m.id)).toEqual(['gpt-5.4', 'gpt-5.3-codex', 'o4-mini'])
    expect(all[2].models.map((m) => m.id)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6'])
  })

  it('filters by provider name OR specific model name', () => {
    const byModel = filterMentionableProviders(providers, 'claude', 'o4')
    expect(byModel.map((m) => m.provider.id)).toEqual(['codex'])
    expect(byModel[0].matchedByModel).toBe(true)
    expect(byModel[0].models.map((m) => m.id)).toEqual(['o4-mini'])

    const byFileQuery = filterMentionableProviders(providers, 'claude', 'auth.ts')
    expect(byFileQuery).toEqual([])
  })

  it('honors provider.defaultModel over CLI isDefault in providerDefaultModel and orderedModelsOf', () => {
    const custom = { ...providers[1], defaultModel: 'o4-mini' }
    expect(providerDefaultModel(custom)?.id).toBe('o4-mini')
    expect(orderedModelsOf(custom).map((m) => m.id)).toEqual(['o4-mini', 'gpt-5.3-codex', 'gpt-5.4'])
  })
})

describe('modelMentionPath / parseModelMentionPath', () => {
  it('round-trips provider-only and provider:model chip paths', () => {
    expect(parseModelMentionPath(modelMentionPath('codex'))).toEqual({ provider: 'codex' })
    expect(parseModelMentionPath(modelMentionPath('codex', 'gpt-5.4'))).toEqual({
      provider: 'codex',
      model: 'gpt-5.4',
    })
    expect(parseModelMentionPath('src/auth.ts')).toBeNull()
  })
})

describe('parseLeadingModelMentions', () => {
  it('parses provider-only and provider:model chip mentions cleanly', () => {
    expect(parseLeadingModelMentions('@model:codex:gpt-5.4 帮我审查 auth.ts', providers)).toEqual({
      targets: [{ provider: 'codex', model: 'gpt-5.4' }],
      prompt: '帮我审查 auth.ts',
    })
    expect(
      parseLeadingModelMentions('@model:codex:o4-mini @model:gemini:gemini-2.5-flash 对比方案', providers),
    ).toEqual({
      targets: [
        { provider: 'codex', model: 'o4-mini' },
        { provider: 'gemini', model: 'gemini-2.5-flash' },
      ],
      prompt: '对比方案',
    })
  })

  it('parses formatted @Codex:gpt-5.4 and fast plain-text @codex mentions', () => {
    expect(parseLeadingModelMentions('@Codex:o4-mini 看看并发问题', providers)).toEqual({
      targets: [{ provider: 'codex', model: 'o4-mini' }],
      prompt: '看看并发问题',
    })
    expect(parseLeadingModelMentions('@codex 看看并发问题', providers)).toEqual({
      targets: [{ provider: 'codex' }],
      prompt: '看看并发问题',
    })
    expect(parseLeadingModelMentions('@Codex、@Gemini 对比这两个方案', providers)).toEqual({
      targets: [{ provider: 'codex' }, { provider: 'gemini' }],
      prompt: '对比这两个方案',
    })
    expect(parseLeadingModelMentions('@Claude Code:claude-opus-4-6 review this', providers)).toEqual({
      targets: [{ provider: 'claude', model: 'claude-opus-4-6' }],
      prompt: 'review this',
    })
    expect(parseLeadingModelMentions('@Claude Code: review this', providers)).toEqual({
      targets: [{ provider: 'claude' }],
      prompt: 'review this',
    })
    expect(parseLeadingModelMentions('@codex', providers)).toEqual({
      targets: [{ provider: 'codex' }],
      prompt: '',
    })
  })

  it('returns null for mid-sentence mentions, file paths, or plain natural language', () => {
    expect(parseLeadingModelMentions('你先重构限流，顺便让 @Codex:o4-mini 审查 auth.ts', providers)).toBeNull()
    expect(parseLeadingModelMentions('让 Codex 帮我审查一下当前改动', providers)).toBeNull()
    expect(parseLeadingModelMentions('@src/middleware/auth.ts 解释一下', providers)).toBeNull()
    expect(parseLeadingModelMentions('@codex/config.ts 帮我看下', providers)).toBeNull()
  })
})

describe('inferMentionIsolation', () => {
  it('selects readonly for pure review/Q&A and isolated for write/implement tasks', () => {
    expect(inferMentionIsolation('帮我审查一下 auth.ts 的并发安全')).toBe('readonly')
    expect(inferMentionIsolation('对比这两种记忆架构哪个更好？')).toBe('readonly')
    expect(inferMentionIsolation('帮我实现双 Token 轮换逻辑并补充单测')).toBe('isolated')
    expect(inferMentionIsolation('帮我看看 auth.ts 并修复那个竞态 bug')).toBe('isolated')
  })
})

describe('modelDisplayParts / formatModelDisplay / modelShortLabel', () => {
  it('avoids redundant provider prefixes and resolves friendly model labels', () => {
    expect(modelDisplayParts('gemini', 'gemini-2.5-pro', providers)).toEqual({
      providerId: 'gemini',
      primary: 'Gemini 2.5 Pro',
      full: 'Gemini 2.5 Pro',
    })
    expect(modelDisplayParts('codex', 'gpt-5.4', providers)).toEqual({
      providerId: 'codex',
      primary: 'Codex',
      secondary: 'GPT-5.4',
      full: 'Codex · GPT-5.4',
    })
    expect(formatModelDisplay('claude', 'claude-sonnet-4-6', providers)).toBe('Claude Code · Sonnet 4.6')
    expect(formatModelDisplay('codex', undefined, providers)).toBe('Codex')
    expect(modelShortLabel(providers[2], providers[2].models[0])).toBe('2.5 Pro')
    expect(modelShortLabel(providers[1], providers[1].models[1])).toBe('GPT-5.4')
  })

  it('preserves secondary account alias when multiple providers share a family', () => {
    const multiAccount: Provider[] = [
      {
        ...makeProvider('claude', 'Claude', [makeModel('claude-sonnet-4-6', 'Claude Sonnet 4.6', true)]),
        family: 'claude',
      },
      {
        ...makeProvider('claude-work', 'Claude Work', [makeModel('claude-sonnet-4-6', 'Claude Sonnet 4.6', true)]),
        family: 'claude',
      },
    ]
    expect(formatModelDisplay('claude-work', 'claude-sonnet-4-6', multiAccount)).toBe('Claude Work · Claude Sonnet 4.6')
  })
})

describe('splitModelMentions', () => {
  it('splits inline provider/model mentions cleanly while ignoring emails and file paths', () => {
    expect(splitModelMentions('先改限流，顺便让 @Codex:gpt-5.4 审查 auth.ts', providers)).toEqual([
      { text: '先改限流，顺便让 ' },
      { mention: { provider: 'codex', model: 'gpt-5.4' }, raw: '@Codex:gpt-5.4' },
      { text: ' 审查 auth.ts' },
    ])
    expect(
      splitModelMentions('请@Gemini:gemini-2.5-pro看看，别发到 dev@codex.com 或 @codex/config.ts', providers),
    ).toEqual([
      { text: '请' },
      { mention: { provider: 'gemini', model: 'gemini-2.5-pro' }, raw: '@Gemini:gemini-2.5-pro' },
      { text: '看看，别发到 dev@codex.com 或 @codex/config.ts' },
    ])
  })

  it('prioritizes exact provider id over another provider display label and disambiguates duplicate labels by id', () => {
    const colliding: Provider[] = [
      { ...makeProvider('codex-team', 'Codex', [makeModel('gpt-5.4', 'GPT-5.4', true)]), family: 'codex' },
      { ...makeProvider('codex', 'Codex Personal', [makeModel('gpt-5.4', 'GPT-5.4', true)]), family: 'codex' },
      { ...makeProvider('codex-alt', 'Codex', [makeModel('o3', 'o3', true)]), family: 'codex' },
    ]
    expect(parseLeadingModelMentions('@codex:gpt-5.4 check auth', colliding)).toEqual({
      targets: [{ provider: 'codex', model: 'gpt-5.4' }],
      prompt: 'check auth',
    })
    expect(parseLeadingModelMentions('@codex-alt:o3 check auth', colliding)).toEqual({
      targets: [{ provider: 'codex-alt', model: 'o3' }],
      prompt: 'check auth',
    })
  })
})
