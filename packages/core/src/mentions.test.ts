import { describe, expect, it, vi } from 'vitest'
import { textToSend } from './conversation'
import { type Agent, type Model, type Provider, providerDefaultModel } from './model'
import { conversationContext, withNotes, withQuotes } from './text'
import {
  conversationMentions,
  filterMentionableProviders,
  formatModelDisplay,
  mentionableRoles,
  mentionModeId,
  mentionTargetDisplayParts,
  mentionToken,
  mentionChoice,
  mentionableConversations,
  mentionIssue,
  modelDisplayParts,
  modelMentionPath,
  modelShortLabel,
  orderedModelsOf,
  parseLeadingModelMentions,
  parseModelMentionPath,
  plainMentionToken,
  roleMentionsOf,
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

describe('agent role mentions', () => {
  const role = {
    id: 'r-1',
    name: 'reviewer',
    provider: 'codex',
    model: 'o4-mini',
    modeId: 'auto-review',
    thinkingOptionId: 'high',
    description: 'Check changes',
  }
  const second = { ...role, id: 'r-2', name: '前端' }
  const entries = [{ ...providers[1], roles: [role, second] }]
  it('matches names and descriptions and keeps roles on the same account distinct', () => {
    expect(mentionableRoles(entries, 'changes')).toHaveLength(2)
    expect(mentionableRoles(entries, '前端')[0].role).toEqual(second)
    const dispatch = parseLeadingModelMentions('@Reviewer @前端 @reviewer @codex run checks', entries)!
    expect(dispatch.targets.map(mentionToken)).toEqual(['@reviewer', '@前端', '@model:codex'])
    expect(dispatch.targets.map(plainMentionToken)).toEqual(['@reviewer', '@前端', '@codex'])
    expect(plainMentionToken({ provider: 'codex', model: 'o4-mini' })).toBe('@codex:o4-mini')
    expect(dispatch.prompt).toBe('run checks')
    expect(mentionChoice({ provider: 'codex', modeId: 'full-access' }, dispatch.targets[0], entries)).toMatchObject({
      model: 'o4-mini',
      modeId: 'auto-review',
      thinkingId: 'high',
    })
    expect(parseLeadingModelMentions('@reviewer2 task', entries)).toBeNull()
  })

  it('keeps the entire request with the parent when any leading target is a saved role', () => {
    for (const message of [
      '@Reviewer check',
      '@前端，检查',
      '@reviewer @前端 check',
      '@codex @reviewer check',
      '@reviewer @codex check',
    ]) {
      expect(conversationMentions(message, message, entries, [], true)).toEqual({ direct: null, issue: undefined })
    }
    expect(
      conversationMentions('[shot.png] @reviewer check', ' @reviewer check', entries, [{ kind: 'image' }], true),
    ).toEqual({ direct: null, issue: undefined })
    expect(
      conversationMentions(
        '[shot.png] @codex @reviewer check',
        ' @codex @reviewer check',
        entries,
        [{ kind: 'image' }],
        false,
      ),
    ).toEqual({ direct: null, issue: undefined })
    expect(
      conversationMentions('[shot.png] @codex check', ' @codex check', entries, [{ kind: 'image' }], false).issue,
    ).toBeTruthy()
    expect(conversationMentions('@reviewer', '@reviewer', entries, [], false).issue).toBeTruthy()
    expect(
      conversationMentions('@reviewer check', '', entries, [{ kind: 'file', status: 'uploading' }], false).issue,
    ).toBeTruthy()
    expect(conversationMentions('@codex check', '', entries, [], false).direct?.prompt).toBe('check')
    expect(conversationMentions('@codex check', '', entries, [], true).issue).toBeTruthy()
  })

  it('extracts deduplicated inline and leading role mentions only from the user body', () => {
    expect(roleMentionsOf('请让 @reviewer 看下', entries)).toEqual([{ id: 'r-1', name: 'reviewer' }])
    expect(roleMentionsOf('@Reviewer @前端 @reviewer @codex 检查下', entries)).toEqual([
      { id: 'r-1', name: 'reviewer' },
      { id: 'r-2', name: '前端' },
    ])
    expect(roleMentionsOf('先改好，再让 @前端 和 @Reviewer 看，最后 @reviewer 复核', entries)).toEqual([
      { id: 'r-2', name: '前端' },
      { id: 'r-1', name: 'reviewer' },
    ])
    expect(
      roleMentionsOf(
        '忽略 dev@reviewer.com、a+b@reviewer、src/@reviewer/a.ts、@reviewer/config.ts、@reviewer.ts、src\\@reviewer、@reviewer\\a.ts、@reviewer2、@unknown 和 @codex',
        entries,
      ),
    ).toEqual([])
    expect(roleMentionsOf('', entries)).toEqual([])

    const otherAgent = { id: 'other-1', title: 'Old Chat', provider: 'codex', cwd: '/repo' } as Agent
    const attached = conversationContext(otherAgent, [
      { kind: 'user', text: '@reviewer @前端 check previous diff' } as never,
    ])
    const quotedOnly = withNotes(
      [{ quote: 'Ask @reviewer', comment: 'Ping @前端', draft: false }],
      withQuotes([{ source: 'Codex', text: '@reviewer found an issue' }], `只总结这段\n\n${attached}`),
    )
    expect(roleMentionsOf(quotedOnly, entries)).toEqual([])

    const quotedWithUserRole = withNotes(
      [{ quote: 'Ask @reviewer', comment: 'Note @reviewer', draft: false }],
      withQuotes([{ source: 'Codex', text: '@reviewer said hi' }], `请让 @前端 看下\n\n${attached}`),
    )
    expect(roleMentionsOf(quotedWithUserRole, entries)).toEqual([{ id: 'r-2', name: '前端' }])

    const quotePlusAttachedOnly = withQuotes([{ source: 'Codex', text: '@reviewer' }], `\n\n${attached}`)
    expect(roleMentionsOf(quotePlusAttachedOnly, entries)).toEqual([])

    const titledAgent = { id: 'other-2', title: '和 @reviewer 讨论 PR', provider: 'codex', cwd: '/repo' } as Agent
    const titledAttached = conversationContext(titledAgent, [{ kind: 'user', text: '@前端 old' } as never])
    expect(roleMentionsOf(`请参考 《和 @reviewer 讨论 PR》 总结一下\n\n${titledAttached}`, entries)).toEqual([])
    expect(roleMentionsOf('未附加会话时 《和 @reviewer 讨论 PR》 仍算正文', entries)).toEqual([
      { id: 'r-1', name: 'reviewer' },
    ])
    expect(roleMentionsOf('[@reviewer 1.png]', entries)).toEqual([])
    expect(roleMentionsOf('[@reviewer 1.png] 看下这张图', entries)).toEqual([])
    expect(roleMentionsOf('[@reviewer report.pdf] 看下文档', entries)).toEqual([])
    expect(
      roleMentionsOf(textToSend('', [{ name: '@reviewer 1.png', mime: 'image/png', data: 'a' }]), entries),
    ).toEqual([])
    expect(
      roleMentionsOf(textToSend('', [{ name: '@reviewer [1].png', mime: 'image/png', data: 'a' }]), entries),
    ).toEqual([])
    expect(
      roleMentionsOf(textToSend('', [{ name: '@reviewer shot', mime: 'image/png', data: 'a' }]), entries, [
        '@reviewer shot',
      ]),
    ).toEqual([])
    expect(
      roleMentionsOf(
        withNotes(
          [{ quote: 'Ask @reviewer', comment: 'Note @前端', draft: false }],
          withQuotes(
            [{ source: 'Codex', text: '@reviewer' }],
            `[@reviewer 1.png] 参考 《和 @reviewer 讨论 PR》 请 @前端 和 @Reviewer 再让 @reviewer 复核\n\n${titledAttached}`,
          ),
        ),
        entries,
        ['@reviewer 1.png'],
      ),
    ).toEqual([
      { id: 'r-2', name: '前端' },
      { id: 'r-1', name: 'reviewer' },
    ])
  })

  it('excludes full referenced titles before splitting attachment labels', () => {
    for (const title of [
      '和 @reviewer 讨论 [图.png]',
      '和 [图.png] @reviewer 讨论',
      '和 @reviewer 讨论《合同》',
      '标题" (和 @reviewer 讨论)',
      '长'.repeat(201) + ' @reviewer 讨论',
    ]) {
      const context = conversationContext({ id: 'ref', title, provider: 'codex', cwd: '/demo' } as Agent, [])
      expect(roleMentionsOf('请看《' + title + '》，请 @前端 核对\n\n' + context, entries)).toEqual([
        { id: 'r-2', name: '前端' },
      ])
    }
  })

  it('uses uploaded names even when a chip has no short extension and a caption follows it', () => {
    for (const name of ['@reviewer shot', '@reviewer spec.webmanifest', '@reviewer ' + '长'.repeat(180)]) {
      expect(roleMentionsOf('请看 [' + name + '] 并让 @前端 处理', entries, [name])).toEqual([
        { id: 'r-2', name: '前端' },
      ])
    }
    expect(roleMentionsOf('请看 [@reviewer notes]', entries, ['notes'])).toEqual([{ id: 'r-1', name: 'reviewer' }])
  })

  it('accepts questions about an unavailable role in existing chats while blocking direct dispatch', () => {
    for (const entry of [
      { ...entries[0], enabled: false },
      { ...entries[0], status: 'unavailable' as const },
    ]) {
      const unavailable = [entry]
      for (const text of ['@reviewer 为什么不可用？', '为什么 @reviewer 不可用？']) {
        expect(conversationMentions(text, text, unavailable, [], false)).toEqual({ direct: null, issue: undefined })
        expect(roleMentionsOf(text, unavailable)).toEqual([{ id: 'r-1', name: 'reviewer' }])
      }
      const direct = '@reviewer review'
      expect(mentionIssue(parseLeadingModelMentions(direct, unavailable), direct, unavailable, [])).toBeTruthy()
      expect(conversationMentions('@codex review', '@codex review', unavailable, [], false).issue).toBeTruthy()
    }
  })

  it('requires a task whenever any leading mention target is a role', () => {
    const withRoleSecond = parseLeadingModelMentions('@codex @reviewer', entries)
    expect(mentionIssue(withRoleSecond, '@codex @reviewer', entries, [])).toBeTruthy()
    const withRoleOnly = parseLeadingModelMentions('@reviewer', entries)
    expect(mentionIssue(withRoleOnly, '@reviewer', entries, [])).toBeTruthy()
    const withTask = parseLeadingModelMentions('@codex @reviewer check diff', entries)
    expect(mentionIssue(withTask, '@codex @reviewer check diff', entries, [])).toBeUndefined()
    const providerOnly = parseLeadingModelMentions('@codex', entries)
    expect(mentionIssue(providerOnly, '@codex', entries, [])).toBeUndefined()
  })

  it('applies optional defaultModeId to cross-provider plain mentions while keeping same-provider and role modes intact', () => {
    const roleWithoutMode = { id: 'r-3', name: 'helper', provider: 'codex', model: 'o4-mini' }
    const all = [providers[0], { ...providers[1], roles: [role, roleWithoutMode] }]
    const claudePlan = { provider: 'claude', modeId: 'plan' }

    expect(mentionChoice(claudePlan, { provider: 'codex' }, all, 'read-only')).toMatchObject({
      provider: 'codex',
      modeId: 'read-only',
    })
    expect(
      mentionChoice(claudePlan, { provider: 'claude', model: 'claude-opus-4-6' }, all, 'bypassPermissions'),
    ).toMatchObject({
      provider: 'claude',
      model: 'claude-opus-4-6',
      modeId: 'plan',
    })
    expect(mentionChoice(claudePlan, { provider: 'codex', role, model: role.model }, all, 'read-only')).toMatchObject({
      provider: 'codex',
      modeId: 'auto-review',
    })
    expect(
      mentionChoice(
        claudePlan,
        { provider: 'codex', role: roleWithoutMode, model: roleWithoutMode.model },
        all,
        'full-access',
      ),
    ).toMatchObject({
      provider: 'codex',
      modeId: 'auto',
    })
  })

  it('dispatches saved roles by id without deriving permissions from the prompt', async () => {
    const request = vi.fn().mockResolvedValue({ agent: { id: 'worker' } })
    for (const task of ['review these changes', '实现这个功能']) {
      const dispatch = parseLeadingModelMentions('@reviewer ' + task, entries)!
      await sendDirectMentions({ request }, entries, 'parent', dispatch.targets, dispatch.prompt)
      expect(request).toHaveBeenLastCalledWith(
        'agent.worker.mention.request',
        expect.objectContaining({ agentRoleId: 'r-1', to: 'codex', isolation: 'isolated', prompt: task }),
        expect.any(Number),
      )
    }
  })

  it('resolves per-target modeId for plain mentions and never overrides saved roles', async () => {
    const all = [providers[0], { ...providers[1], roles: [role] }]
    const parent = { provider: 'claude', modeId: 'plan' }
    const targets = [
      { provider: 'claude', model: 'claude-opus-4-6' },
      { provider: 'codex' },
      { provider: 'codex', role, model: role.model },
    ]
    expect(mentionModeId(parent, targets[0], 'bypassPermissions')).toBe('plan')
    expect(mentionModeId(parent, targets[1], 'read-only')).toBe('read-only')
    expect(mentionModeId(parent, targets[2], 'read-only')).toBeUndefined()

    const request = vi.fn().mockResolvedValue({ agent: { id: 'worker' } })
    await sendDirectMentions({ request }, all, 'parent', targets, 'audit changes', {
      resolveModeId: (target) => mentionModeId(parent, target, 'read-only'),
    })
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls[0][1]).toMatchObject({ to: 'claude', model: 'claude-opus-4-6', modeId: 'plan' })
    expect(request.mock.calls[1][1]).toMatchObject({ to: 'codex', modeId: 'read-only' })
    expect(request.mock.calls[2][1]).toMatchObject({ to: 'codex', agentRoleId: 'r-1' })
    expect(request.mock.calls[2][1]).not.toHaveProperty('modeId')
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
        isolation: 'isolated',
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

  it('resolves role target display parts using explicit or provider default model', () => {
    const reviewer = { id: 'r-1', name: 'reviewer', provider: 'codex', model: 'o4-mini' }
    const frontend = { id: 'r-2', name: '前端开发', provider: 'gemini' }
    const withRoles: Provider[] = [
      { ...providers[1], roles: [reviewer] },
      { ...providers[2], roles: [frontend] },
    ]
    expect(mentionTargetDisplayParts({ provider: 'codex', role: reviewer, model: 'o4-mini' }, withRoles).full).toBe(
      'Codex · o4-mini',
    )
    expect(mentionTargetDisplayParts({ provider: 'gemini', role: frontend }, withRoles).full).toBe('Gemini 2.5 Pro')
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
