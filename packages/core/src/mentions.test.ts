import { describe, expect, it, vi } from 'vitest'
import { type Agent, type Model, type Provider, providerDefaultModel } from './model'
import {
  filterMentionableProviders,
  formatModelDisplay,
  inferMentionIsolation,
  mentionChoice,
  mentionableConversations,
  mentionIssue,
  modelDisplayParts,
  modelMentionPath,
  modelShortLabel,
  orderedModelsOf,
  parseLeadingModelMentions,
  parseModelMentionPath,
  sendDirectMentions,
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
  it.each([
    '只检查，不要修改文件',
    '看看这次修复有没有遗漏',
    '检查这次改动',
    '看看改动',
    '审查修改是否正确',
    '分析怎么实现',
    'Review changes to fix #123',
    'review only, do not edit files',
    'Do not modify anything',
    '看看 [fix.ts] 的问题',
    '《修复登录》 [edit.txt] @src/fix.ts `git patch`',
    'What did this fix change?',
    '帮忙看看',
  ])('stays read-only for %s', (prompt) => {
    expect(inferMentionIsolation(prompt)).toBe('readonly')
  })

  it.each(['检查并修复', '审查然后修改文件', 'Review and fix', 'fix this bug', '实现搜索'])(
    'isolates edits for %s',
    (prompt) => {
      expect(inferMentionIsolation(prompt)).toBe('isolated')
    },
  )

  it('selects readonly for pure review/Q&A and isolated for write/implement tasks', () => {
    expect(inferMentionIsolation('帮我审查一下 auth.ts 的并发安全')).toBe('readonly')
    expect(inferMentionIsolation('对比这两种记忆架构哪个更好？')).toBe('readonly')
    expect(inferMentionIsolation('帮我实现双 Token 轮换逻辑并补充单测')).toBe('isolated')
    expect(inferMentionIsolation('帮我看看 auth.ts 并修复那个竞态 bug')).toBe('isolated')
  })
})

describe('direct user mentions', () => {
  it('rejects incomplete uploads, explicitly queued requests and stale providers before dispatch', () => {
    const raw = '@codex check this'
    const direct = parseLeadingModelMentions(raw, providers)
    expect(mentionIssue(direct, raw, providers, [{ kind: 'file', status: 'uploading' }])).toBeTruthy()
    expect(mentionIssue(direct, raw, providers, [{ kind: 'file', status: 'failed' }])).toBeTruthy()
    expect(mentionIssue(direct, raw, providers, [], { queued: true })).toBeTruthy()
    expect(mentionIssue(null, raw, providers, [{ kind: 'image' }])).toBeTruthy()
    const unavailable = providers.map((entry) => ({ ...entry, enabled: false }))
    expect(mentionIssue(parseLeadingModelMentions(raw, unavailable), raw, unavailable, [])).toBeTruthy()
    expect(mentionIssue(null, '@model:old-id check this', providers, [])).toBeTruthy()
  })

  it('uses the chosen account’s own defaults for a new conversation and blocks unsafe multi-target launches', () => {
    const raw = '@claude @codex check this'
    const direct = parseLeadingModelMentions(raw, providers)
    const current = { provider: 'claude', modeId: 'plan', features: { secret: true } }
    const choice = mentionChoice(current, { provider: 'codex', model: 'o4-mini' }, providers)
    expect(choice).toMatchObject({ provider: 'codex', modeId: 'auto', model: 'o4-mini' })
    expect(choice).not.toHaveProperty('features')
    expect(mentionIssue(direct, raw, providers, [], { singleTargetOnly: true })).toBeTruthy()
    expect(mentionIssue(direct, raw, providers, [{ kind: 'image' }])).toBeUndefined()
  })

  it('pins the named manual-only account and sends the original instruction separately from context', async () => {
    const request = vi.fn().mockResolvedValue({ agent: { id: 'worker', lineage: { userMention: true } } })
    const target = { ...providers[1], allowAutoRoute: false, defaultModel: 'o4-mini' }
    const input = { task: 'Check the report', attachments: [{ path: '/uploads/report' }], images: [{ data: 'abc' }] }
    const prompt = 'Notes on your reply: please rewrite and modify files\nCheck the report'
    const result = await sendDirectMentions({ request }, [target], 'parent', [{ provider: 'codex' }], prompt, input)
    expect(result.created[0].lineage?.userMention).toBe(true)
    expect(result.failedTargets).toEqual([])
    expect(request).toHaveBeenCalledWith(
      'agent.worker.mention.request',
      expect.objectContaining({
        parentAgentId: 'parent',
        to: 'codex',
        model: 'o4-mini',
        prompt,
        ...input,
        isolation: 'shared-readonly',
        notifyParent: true,
        context: { mode: 'brief' },
      }),
      expect.any(Number),
    )
    expect(request.mock.calls[0][1]).not.toHaveProperty('token')
    expect(request.mock.calls[0][1]).not.toHaveProperty('route')
  })

  it('keeps failed targets for retry without falling back to a generic spawn on older services', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ agent: { id: 'first' } })
      .mockRejectedValueOnce(new Error('Unsupported service request: agent.worker.mention.request'))
    const targets = [{ provider: 'codex' }, { provider: 'gemini', model: 'exact' }]
    const result = await sendDirectMentions({ request }, providers, 'parent', targets, 'Review and fix')
    expect(result.created.map((worker) => worker.id)).toEqual(['first'])
    expect(result.failedTargets).toEqual([targets[1]])
    expect(String(result.firstError)).toMatch(/Update Aries|更新/)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0][1].wakeGroupId).toBe(request.mock.calls[1][1].wakeGroupId)
    expect(request.mock.calls[1][1]).toMatchObject({ model: 'exact', isolation: 'isolated' })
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

describe('mentionableConversations', () => {
  const agents = Object.fromEntries(
    [
      { id: 'here', title: 'Here', updatedAt: '9' },
      { id: 'a', title: 'Fix login', updatedAt: '1' },
      { id: 'b', title: 'Login page', updatedAt: '3' },
      { id: 'c', title: 'Docs', updatedAt: '2' },
      { id: 'd', title: 'Old', updatedAt: '0' },
      { id: 'gone', title: 'Login, archived', updatedAt: '8', archived: true },
      { id: 'worker', title: 'Login worker', updatedAt: '7', parentId: 'a' },
    ].map((a) => [a.id, a as unknown as Agent]),
  )
  const ids = (query: string) => mentionableConversations(agents, 'here', query).map((a) => a.id)
  it('lists the latest three, without the one typed in, archived ones and workers', () => {
    expect(ids('')).toEqual(['b', 'c', 'a'])
  })
  it('finds by name', () => {
    expect(ids('LOGIN')).toEqual(['b', 'a'])
    expect(ids('nothing')).toEqual([])
  })
})
