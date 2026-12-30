import { describe, expect, it } from 'vitest'
import type { AgentRole, Provider } from '@aries/core/model'
import {
  draftForExistingRole,
  draftForNewRole,
  roleFromDraft,
  roleNameProblem,
  roleSummaryParts,
  switchRoleModel,
  switchRoleProvider,
  takenRoleNames,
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
  it('preserves out-of-catalog model, mode and thinking when editing only description', () => {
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
    expect(roleFromDraft(draft, existing.id)).toEqual({
      id: 'r-legacy',
      name: 'reviewer',
      provider: 'bare',
      model: 'retired-model-id',
      modeId: 'read-only',
      thinkingOptionId: 'ultra',
      description: 'Updated description',
      instructions: 'Stay concise',
    })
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
    })
    expect(created.id).toBeTruthy()
    expect(created).toEqual({
      id: created.id,
      name: 'auditor',
      provider: 'codex',
      instructions: 'Check edge cases',
    })
  })

  it('resets model, mode and thinking when switching providers and clears unsupported fields', () => {
    const initial = draftForNewRole([claude, codex, bare])
    expect(initial.provider).toBe('claude')
    expect(initial.model).toBe('claude-sonnet-4-6')
    expect(initial.thinkingOptionId).toBe('high')
    expect(initial.modeId).toBe('default')

    const onCodex = switchRoleProvider(initial, 'codex', [claude, codex, bare])
    expect(onCodex.provider).toBe('codex')
    expect(onCodex.model).toBe('gpt-5.4')
    expect(onCodex.thinkingOptionId).toBe('medium')
    expect(onCodex.modeId).toBe('auto')

    const onBare = switchRoleProvider(onCodex, 'bare', [claude, codex, bare])
    expect(onBare.provider).toBe('bare')
    expect(onBare.model).toBe('')
    expect(onBare.thinkingOptionId).toBe('')
    expect(onBare.modeId).toBe('')
  })

  it('clears and restores thinking levels cleanly when switching models', () => {
    const base = draftForNewRole([claude])
    const noThink = switchRoleModel(base, 'claude-haiku-4-5', claude)
    expect(noThink.model).toBe('claude-haiku-4-5')
    expect(noThink.thinkingOptionId).toBe('')

    const restored = switchRoleModel(noThink, 'claude-sonnet-4-6', claude)
    expect(restored.model).toBe('claude-sonnet-4-6')
    expect(restored.thinkingOptionId).toBe('high')

    const defaultExplicit = { ...restored, thinkingOptionId: '' }
    expect(switchRoleModel(defaultExplicit, '', claude).thinkingOptionId).toBe('')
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

  it('shows raw unknown model id alongside thinking and mode in roleSummaryParts', () => {
    const summary = roleSummaryParts(
      {
        id: 'r1',
        name: 'legacy',
        provider: 'codex',
        model: 'gpt-4.1-retired',
        thinkingOptionId: 'xhigh',
        modeId: 'read-only',
      },
      [codex],
      idTranslate,
      idFormat,
    )
    expect(summary.providerLabel).toBe('Codex')
    expect(summary.modelLabel).toBe('gpt-4.1-retired')
    expect(summary.modelUnknown).toBe(true)
    expect(summary.thinkingLabel).toBe('xhigh')
    expect(summary.modeLabel).toBe('Read Only')
  })
})
