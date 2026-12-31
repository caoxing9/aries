import { describe, expect, it } from 'vitest'
import type { AgentRole, Provider } from '@aries/core/model'
import {
  draftForExistingRole,
  draftForNewRole,
  isRoleReadOnlyMode,
  removeRole,
  roleContextHint,
  roleFromDraft,
  roleModeHint,
  roleNameProblem,
  roleNotifyParentHint,
  roleShortcutHint,
  roleSummaryParts,
  roleWithShortcut,
  roleWorkspaceHint,
  switchRoleModel,
  switchRoleProvider,
  takenRoleNames,
  upsertRole,
} from './rolesLib'

const claude: Provider = {
  id: 'claude',
  label: 'Claude Code',
  status: 'ready',
  enabled: true,
  defaultMode: 'default',
  models: [
    {
      id: 'claude-sonnet-4-6',
      label: 'Sonnet 4.6',
      description: '',
      isDefault: true,
      thinking: [
        { id: 'low', label: 'Low', description: '' },
        { id: 'high', label: 'High', description: '' },
      ],
      defaultThinking: 'high',
    },
    {
      id: 'claude-haiku-4-5',
      label: 'Haiku 4.5',
      description: '',
      isDefault: false,
      thinking: [],
    },
  ],
  modes: [
    { id: 'default', label: 'Always Ask', description: '' },
    { id: 'plan', label: 'Plan Mode', description: '' },
  ],
}

const codex: Provider = {
  id: 'codex',
  label: 'Codex',
  status: 'ready',
  enabled: true,
  defaultMode: 'auto',
  models: [
    {
      id: 'gpt-5.4',
      label: 'GPT-5.4',
      description: '',
      isDefault: true,
      thinking: [
        { id: 'medium', label: 'Medium', description: '' },
        { id: 'xhigh', label: 'Extra high', description: '' },
      ],
      defaultThinking: 'medium',
    },
  ],
  modes: [
    { id: 'auto', label: 'Default Permissions', description: '' },
    { id: 'read-only', label: 'Read Only', description: '' },
  ],
}

const codexWork: Provider = {
  ...codex,
  id: 'codex-work',
  label: 'Codex Work',
}

const bare: Provider = {
  id: 'bare',
  label: 'Bare',
  status: 'ready',
  enabled: true,
  models: [],
  modes: [],
}

const idTranslate = (s: string) => s
const idFormat = (s: string, ...args: (string | number)[]) => {
  let i = 0
  return s.replace(/\{\}/g, () => String(args[i++] ?? ''))
}

describe('rolesLib', () => {
  it('preserves out-of-catalog model, mode, thinking and unset execution fields when editing only description', () => {
    const existing: AgentRole = {
      id: 'r-legacy',
      name: 'reviewer',
      provider: 'bare',
      model: 'retired-model-id',
      modeId: 'read-only',
      thinkingOptionId: 'ultra',
      description: 'Old description',
      instructions: 'Stay concise',
    }
    const draft = { ...draftForExistingRole(existing), description: 'Updated description' }
    const saved = roleFromDraft(draft, existing.id)
    expect(saved).toEqual({
      id: 'r-legacy',
      name: 'reviewer',
      provider: 'bare',
      model: 'retired-model-id',
      modeId: 'read-only',
      thinkingOptionId: 'ultra',
      description: 'Updated description',
      instructions: 'Stay concise',
    })
    expect('workspace' in saved).toBe(false)
    expect('context' in saved).toBe(false)
    expect('notifyParent' in saved).toBe(false)
    expect('shortcut' in saved).toBe(false)
  })

  it('omits empty optional fields and generates an id for new roles', () => {
    const created = roleFromDraft({
      name: '  auditor  ',
      icon: '   ',
      provider: 'codex',
      model: '',
      modeId: '  ',
      thinkingOptionId: '',
      description: '',
      instructions: ' Check edge cases ',
      workspace: '',
      context: '',
      notifyParent: '',
      shortcut: '',
    })
    expect(created.id).toBeTruthy()
    expect(created).toEqual({
      id: created.id,
      name: 'auditor',
      provider: 'codex',
      instructions: 'Check edge cases',
    })
    expect('workspace' in created).toBe(false)
    expect('context' in created).toBe(false)
    expect('notifyParent' in created).toBe(false)
    expect('shortcut' in created).toBe(false)
  })

  it('round-trips workspace, context, tri-state notifyParent, and shortcut accurately', () => {
    const role: AgentRole = {
      id: 'r-btw',
      name: 'sidekick',
      provider: 'claude',
      workspace: 'shared',
      context: 'fork',
      notifyParent: false,
      shortcut: 'btw',
    }
    const draft = draftForExistingRole(role)
    expect(draft.workspace).toBe('shared')
    expect(draft.context).toBe('fork')
    expect(draft.notifyParent).toBe('false')
    expect(draft.shortcut).toBe('btw')
    expect(roleFromDraft(draft, role.id)).toEqual(role)

    const turnedOn = roleFromDraft({ ...draft, workspace: 'isolated', context: 'diff', notifyParent: 'true' }, role.id)
    expect(turnedOn).toEqual({
      id: 'r-btw',
      name: 'sidekick',
      provider: 'claude',
      workspace: 'isolated',
      context: 'diff',
      notifyParent: true,
      shortcut: 'btw',
    })

    const inherited = roleFromDraft({ ...draft, workspace: '', context: '', notifyParent: '', shortcut: '' }, role.id)
    expect(inherited).toEqual({ id: 'r-btw', name: 'sidekick', provider: 'claude' })
    expect('workspace' in inherited).toBe(false)
    expect('context' in inherited).toBe(false)
    expect('notifyParent' in inherited).toBe(false)
    expect('shortcut' in inherited).toBe(false)
  })

  it('resets incompatible model, mode and thinking when switching providers while keeping unrelated settings', () => {
    const initial = {
      ...draftForNewRole([claude, codex, bare]),
      name: 'reviewer',
      icon: '🔍',
      description: 'Find regressions',
      instructions: 'Be strict',
      workspace: 'shared' as const,
      context: 'diff' as const,
      notifyParent: 'true' as const,
      shortcut: 'review' as const,
    }
    expect(initial.provider).toBe('claude')
    expect(initial.model).toBe('claude-sonnet-4-6')
    expect(initial.thinkingOptionId).toBe('high')
    expect(initial.modeId).toBe('default')

    const onCodex = switchRoleProvider(initial, 'codex', [claude, codex, bare])
    expect(onCodex.provider).toBe('codex')
    expect(onCodex.model).toBe('gpt-5.4')
    expect(onCodex.thinkingOptionId).toBe('medium')
    expect(onCodex.modeId).toBe('read-only')
    expect(onCodex.name).toBe('reviewer')
    expect(onCodex.icon).toBe('🔍')
    expect(onCodex.description).toBe('Find regressions')
    expect(onCodex.instructions).toBe('Be strict')
    expect(onCodex.workspace).toBe('shared')
    expect(onCodex.context).toBe('diff')
    expect(onCodex.notifyParent).toBe('true')
    expect(onCodex.shortcut).toBe('review')

    const onBare = switchRoleProvider(onCodex, 'bare', [claude, codex, bare])
    expect(onBare.provider).toBe('bare')
    expect(onBare.model).toBe('')
    expect(onBare.thinkingOptionId).toBe('')
    expect(onBare.modeId).toBe('')
    expect(onBare.workspace).toBe('shared')
    expect(onBare.context).toBe('diff')
    expect(onBare.notifyParent).toBe('true')
    expect(onBare.shortcut).toBe('review')

    const backOnClaude = switchRoleProvider(onBare, 'claude', [claude, codex, bare])
    expect(backOnClaude.modeId).toBe('default')
  })

  it('preserves read-only, compatible selections, and explicit provider-default overrides when switching accounts', () => {
    const existing: AgentRole = {
      id: 'r-review',
      name: 'reviewer',
      provider: 'codex',
      modeId: 'read-only',
      workspace: 'shared',
      context: 'diff',
      notifyParent: true,
      shortcut: 'review',
    }
    const draft = draftForExistingRole(existing)
    const onSibling = switchRoleProvider(draft, 'codex-work', [codex, codexWork, claude])
    expect(onSibling.provider).toBe('codex-work')
    expect(onSibling.model).toBe('')
    expect(onSibling.thinkingOptionId).toBe('')
    expect(onSibling.modeId).toBe('read-only')
    expect(onSibling.workspace).toBe('shared')
    expect(onSibling.context).toBe('diff')
    expect(onSibling.notifyParent).toBe('true')
    expect(onSibling.shortcut).toBe('review')

    const onClaude = switchRoleProvider(onSibling, 'claude', [codex, codexWork, claude])
    expect(onClaude.provider).toBe('claude')
    expect(onClaude.model).toBe('')
    expect(onClaude.thinkingOptionId).toBe('')
    expect(onClaude.modeId).toBe('plan')
    expect(onClaude.workspace).toBe('shared')
    expect(onClaude.context).toBe('diff')
    expect(onClaude.notifyParent).toBe('true')
    expect(onClaude.shortcut).toBe('review')

    const followDefault = draftForExistingRole({ id: 'r-def', name: 'worker', provider: 'codex' })
    const defaultOnClaude = switchRoleProvider(followDefault, 'claude', [codex, claude])
    expect(defaultOnClaude.modeId).toBe('')
    expect(defaultOnClaude.model).toBe('')
    expect(defaultOnClaude.thinkingOptionId).toBe('')
  })

  it('maps permission modes by rank across families, removed accounts, and colliding mode names without escalating', () => {
    const modeOpt = (id: string) => ({ id, label: id, description: '' })
    const makeProvider = (id: string, modes: string[], extra: Partial<Provider> = {}): Provider => ({
      id,
      label: id,
      status: 'ready',
      enabled: true,
      models: [],
      modes: modes.map(modeOpt),
      ...extra,
    })

    const all: Provider[] = [
      makeProvider('claude', ['bypassPermissions', 'auto', 'acceptEdits', 'default', 'plan'], {
        defaultMode: 'bypassPermissions',
      }),
      makeProvider('codex', ['full-access', 'auto', 'read-only'], { defaultMode: 'full-access' }),
      makeProvider('dsh', ['full-access', 'auto', 'read-only'], { family: 'dsh', defaultMode: 'full-access' }),
      makeProvider('custom-ro', ['full-access', 'inspect-only'], {
        defaultMode: 'full-access',
        capabilities: { readOnlyMode: 'inspect-only' },
      }),
      makeProvider('writable-only', ['full-access', 'auto'], { family: 'codex', defaultMode: 'full-access' }),
      makeProvider('offline-work', [], { status: 'unavailable', enabled: false }),
      makeProvider('ranked-a', ['custom'], { capabilities: { modeRanks: { custom: 0 } } }),
      makeProvider('ranked-b', ['custom', 'safe'], {
        defaultMode: 'custom',
        capabilities: { modeRanks: { custom: 4, safe: 0 } },
      }),
      makeProvider('ranked-only-full', ['custom'], {
        defaultMode: 'custom',
        capabilities: { modeRanks: { custom: 4 } },
      }),
    ]

    const cases: [string, string, string, string, string][] = [
      ['codex', 'read-only', 'claude', 'claude', 'plan'],
      ['claude', 'plan', 'dsh', 'dsh', 'read-only'],
      ['claude', 'plan', 'custom-ro', 'custom-ro', 'inspect-only'],
      ['removed-account', 'read-only', 'claude', 'claude', 'plan'],
      ['removed-account', 'plan', 'dsh', 'dsh', 'read-only'],
      ['offline-work', 'read-only', 'claude', 'claude', 'plan'],
      ['removed-account', 'default', 'codex', 'codex', 'read-only'],
      ['codex', 'auto', 'claude', 'claude', 'acceptEdits'],
      ['ranked-a', 'custom', 'ranked-b', 'ranked-b', 'safe'],
      ['codex', 'read-only', 'writable-only', 'writable-only', 'read-only'],
      ['ranked-a', 'custom', 'ranked-only-full', 'ranked-a', 'custom'],
    ]

    for (const [fromProvider, fromMode, toProvider, expectedProvider, expectedMode] of cases) {
      const next = switchRoleProvider(
        draftForExistingRole({ id: 'r', name: 'role', provider: fromProvider, modeId: fromMode }),
        toProvider,
        all,
      )
      expect([next.provider, next.modeId]).toEqual([expectedProvider, expectedMode])
    }
  })

  it('clears and restores thinking levels cleanly when switching models without touching unrelated fields', () => {
    const base = {
      ...draftForNewRole([claude]),
      modeId: 'plan',
      workspace: 'isolated' as const,
      context: 'brief' as const,
      notifyParent: 'false' as const,
      shortcut: 'btw' as const,
    }
    const noThink = switchRoleModel(base, 'claude-haiku-4-5', claude)
    expect(noThink.model).toBe('claude-haiku-4-5')
    expect(noThink.thinkingOptionId).toBe('')
    expect(noThink.modeId).toBe('plan')
    expect(noThink.workspace).toBe('isolated')
    expect(noThink.context).toBe('brief')
    expect(noThink.notifyParent).toBe('false')
    expect(noThink.shortcut).toBe('btw')

    const restored = switchRoleModel(noThink, 'claude-sonnet-4-6', claude)
    expect(restored.model).toBe('claude-sonnet-4-6')
    expect(restored.thinkingOptionId).toBe('high')
    expect(restored.workspace).toBe('isolated')

    const defaultExplicit = { ...restored, thinkingOptionId: '' }
    expect(switchRoleModel(defaultExplicit, '', claude).thinkingOptionId).toBe('')
  })

  it('rebinds shortcuts atomically in a single save while keeping all other role fields intact', () => {
    const reviewer: AgentRole = {
      id: 'r1',
      name: 'reviewer',
      provider: 'codex',
      icon: '🔍',
      modeId: 'read-only',
      workspace: 'shared',
      context: 'diff',
      notifyParent: true,
      shortcut: 'review',
    }
    const sidekick: AgentRole = {
      id: 'r2',
      name: 'sidekick',
      provider: 'claude',
      workspace: 'shared',
      context: 'fork',
      notifyParent: false,
      shortcut: 'btw',
    }
    const worker: AgentRole = {
      id: 'r3',
      name: 'worker',
      provider: 'codex',
      workspace: 'isolated',
      context: 'clean',
      notifyParent: true,
    }
    const roles = [reviewer, sidekick, worker]

    expect(roleWithShortcut(roles, 'review', 'r1')).toBeUndefined()
    expect(roleWithShortcut(roles, 'review', 'r3')).toEqual(reviewer)
    expect(roleWithShortcut(roles, 'btw', 'r3')).toEqual(sidekick)

    const movedToWorker = upsertRole(roles, { ...worker, shortcut: 'review' })
    expect(movedToWorker).toEqual([
      {
        id: 'r1',
        name: 'reviewer',
        provider: 'codex',
        icon: '🔍',
        modeId: 'read-only',
        workspace: 'shared',
        context: 'diff',
        notifyParent: true,
      },
      sidekick,
      { ...worker, shortcut: 'review' },
    ])
    expect('shortcut' in movedToWorker[0]).toBe(false)

    const addedWithBtw = upsertRole(movedToWorker, {
      id: 'r4',
      name: 'quick',
      provider: 'claude',
      context: 'fork',
      shortcut: 'btw',
    })
    expect(addedWithBtw).toHaveLength(4)
    expect('shortcut' in addedWithBtw[1]).toBe(false)
    expect(addedWithBtw[1].context).toBe('fork')
    expect(addedWithBtw[1].notifyParent).toBe(false)
    expect(addedWithBtw[3].shortcut).toBe('btw')

    const unbound = upsertRole(addedWithBtw, {
      id: 'r4',
      name: 'quick',
      provider: 'claude',
      context: 'fork',
    })
    expect('shortcut' in unbound[3]).toBe(false)
    expect(unbound[2].shortcut).toBe('review')
  })

  it('deletes any role down to an empty list without losing fields on surviving roles', () => {
    const a: AgentRole = {
      id: 'default-reviewer',
      name: 'reviewer',
      provider: 'codex',
      workspace: 'shared',
      context: 'diff',
      notifyParent: true,
      shortcut: 'review',
    }
    const b: AgentRole = {
      id: 'custom-helper',
      name: 'helper',
      provider: 'claude',
      workspace: 'isolated',
      context: 'brief',
      notifyParent: false,
      shortcut: 'btw',
    }

    const afterFirst = removeRole([a, b], 'default-reviewer')
    expect(afterFirst).toEqual([b])
    expect(removeRole(afterFirst, 'custom-helper')).toEqual([])
  })

  it('validates role names against pattern and case-insensitive role/provider collisions', () => {
    const roles: AgentRole[] = [
      { id: 'r1', name: 'Reviewer', provider: 'codex' },
      { id: 'r2', name: '前端-助手', provider: 'claude' },
    ]
    const config = { providers: { work: { label: 'Work Bot' } } }
    const taken = takenRoleNames(roles, [claude, codex], config, 'r1')

    expect(roleNameProblem('', taken)).toBe('Enter a role name')
    expect(roleNameProblem('@reviewer', taken)).toBe('Use letters, numbers, hyphens or underscores in the role name')
    expect(roleNameProblem('bad name', taken)).toBe('Use letters, numbers, hyphens or underscores in the role name')
    expect(roleNameProblem('reviewer', taken)).toBeNull()
    expect(roleNameProblem('前端-助手', taken)).toBe('This name is already used by a role or provider')
    expect(roleNameProblem('CODEX', taken)).toBe('This name is already used by a role or provider')
    expect(roleNameProblem('work', taken)).toBe('This name is already used by a role or provider')
    expect(roleNameProblem('work bot', taken)).toBe('Use letters, numbers, hyphens or underscores in the role name')
    expect(roleNameProblem('前端_2', taken)).toBeNull()
  })

  it('shows raw unknown model id, shortcut badge, and configured behavior tags in roleSummaryParts', () => {
    const summary = roleSummaryParts(
      {
        id: 'r1',
        name: 'legacy',
        provider: 'codex',
        model: 'gpt-4.1-retired',
        thinkingOptionId: 'xhigh',
        modeId: 'read-only',
        workspace: 'shared',
        context: 'diff',
        notifyParent: false,
        shortcut: 'review',
      },
      [codex],
      idTranslate,
      idFormat,
    )
    expect(summary.providerLabel).toBe('Codex')
    expect(summary.modelLabel).toBe('gpt-4.1-retired')
    expect(summary.modelExplicit).toBe(true)
    expect(summary.modelTitle).toBeUndefined()
    expect(summary.modelUnknown).toBe(true)
    expect(summary.thinkingLabel).toBe('xhigh')
    expect(summary.thinkingExplicit).toBe(true)
    expect(summary.thinkingTitle).toBeUndefined()
    expect(summary.modeLabel).toBe('Read Only')
    expect(summary.modeExplicit).toBe(true)
    expect(summary.modeTitle).toBeUndefined()
    expect(summary.shortcutLabel).toBe('/review')
    expect(summary.workspaceLabel).toBe('Shared directory')
    expect(summary.contextLabel).toBe('Current Git diff')
    expect(summary.notifyParentLabel).toBe('Don’t notify')
    expect(summary.behaviorTags).toEqual(['Shared directory', 'Current Git diff', 'Don’t notify'])

    const bareSummary = roleSummaryParts({ id: 'r2', name: 'plain', provider: 'codex' }, [codex], idTranslate, idFormat)
    expect(bareSummary.modelLabel).toBe('GPT-5.4')
    expect(bareSummary.modelExplicit).toBe(false)
    expect(bareSummary.modelTitle).toBe('Default (GPT-5.4)')
    expect(bareSummary.thinkingLabel).toBe('Medium')
    expect(bareSummary.thinkingExplicit).toBe(false)
    expect(bareSummary.thinkingTitle).toBe('Default (Medium)')
    expect(bareSummary.modeLabel).toBe('Default Permissions')
    expect(bareSummary.modeExplicit).toBe(false)
    expect(bareSummary.modeTitle).toBe('Default (Default Permissions)')
    expect(bareSummary.shortcutLabel).toBeUndefined()
    expect(bareSummary.behaviorTags).toEqual([])
  })

  it('provides concise contextual hints including shared read-only and native /review priority', () => {
    expect(roleWorkspaceHint('')).toBeUndefined()
    expect(roleWorkspaceHint('shared')).toBe('Uses the current conversation directory.')
    expect(roleWorkspaceHint('isolated')).toBeTruthy()

    expect(roleContextHint('')).toBeUndefined()
    expect(roleContextHint('clean')).toBeTruthy()
    expect(roleContextHint('brief')).toBeTruthy()
    expect(roleContextHint('diff')).toBeTruthy()
    expect(roleContextHint('fork')).toContain('brief')

    expect(roleNotifyParentHint('')).toBeUndefined()
    expect(roleNotifyParentHint('true')).toBeTruthy()
    expect(roleNotifyParentHint('false')).toBeTruthy()

    expect(roleShortcutHint('')).toBeUndefined()
    expect(roleShortcutHint('review')).toBe(
      'Used by Review changes. Typing /review prefers the provider’s native command.',
    )
    expect(roleShortcutHint('btw')).toContain('/btw')

    expect(isRoleReadOnlyMode(codex, 'read-only')).toBe(true)
    expect(isRoleReadOnlyMode(codex, 'auto')).toBe(false)
    expect(isRoleReadOnlyMode(claude, 'plan')).toBe(true)
    expect(isRoleReadOnlyMode(claude, 'default')).toBe(false)

    const readOnlyOpt = {
      id: 'read-only',
      label: 'Read Only',
      description: 'Reads and answers; asks before any change',
    }
    expect(
      roleModeHint({
        modeError: null,
        providerIsAvailable: true,
        modesSupported: true,
        effectiveMode: readOnlyOpt,
        provider: codex,
        workspace: 'shared',
      }),
    ).toBe('Read-only in the shared directory. Cannot edit files.')
    expect(
      roleModeHint({
        modeError: null,
        providerIsAvailable: true,
        modesSupported: true,
        effectiveMode: readOnlyOpt,
        provider: codex,
        workspace: 'isolated',
      }),
    ).toBe('Reads and answers; asks before any change')
    expect(
      roleModeHint({
        modeError: null,
        providerIsAvailable: true,
        modesSupported: true,
        effectiveMode: { id: 'auto', label: 'Default Permissions', description: 'Edits inside workspace' },
        provider: codex,
        workspace: 'shared',
      }),
    ).toBe('Edits inside workspace')
  })
})
