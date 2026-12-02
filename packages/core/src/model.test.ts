import { describe, expect, it } from 'vitest'
import { agentOf, permissionOf, providerFamily, providerOf } from './model'

describe('providerOf and providerFamily', () => {
  it('reads explicit family from snapshot and falls back to id prefix', () => {
    const custom = providerOf({
      provider: 'work',
      family: 'antigravity',
      label: 'Work',
      status: 'ready',
      enabled: true,
      models: [],
      modes: [],
    })
    expect(custom?.family).toBe('antigravity')
    expect(providerFamily('work', custom ? [custom] : [])).toBe('antigravity')
    expect(providerFamily('antigravity-personal')).toBe('antigravity')
    expect(providerFamily('claude_work')).toBe('claude')
  })
})

describe('permissionOf', () => {
  it('preserves structured detail, detailType, warning, and PascalCase summaries', () => {
    const perm = permissionOf({
      id: 'p1',
      kind: 'tool',
      name: 'edit_file',
      warning: 'Outside workspace',
      input: { Path: '/w/app.ts', Target: 'a', Replacement: 'b' },
      detail: {
        type: 'edit',
        filePath: '/w/app.ts',
        unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n',
        addedLines: 1,
        removedLines: 1,
      },
      actions: [{ id: 'allow', label: 'Allow', behavior: 'allow' }],
    })
    expect(perm).toMatchObject({
      id: 'p1',
      kind: 'tool',
      title: 'edit_file',
      description: '/w/app.ts',
      detailType: 'edit',
      warning: 'Outside workspace',
    })
    expect(perm?.detail?.unifiedDiff).toContain('-a\n+b')
  })

  it('summarizes PascalCase CommandLine when description is absent', () => {
    const perm = permissionOf({
      id: 'p2',
      kind: 'tool',
      name: 'run_command',
      input: { CommandLine: 'npm test', Cwd: '/w' },
      detail: { type: 'shell', command: 'npm test', cwd: '/w' },
      actions: [],
    })
    expect(perm?.description).toBe('npm test')
    expect(perm?.detailType).toBe('shell')
  })
})

describe('agentOf', () => {
  it('parses additionalDirectories and provider features', () => {
    const agent = agentOf({
      id: 'a1',
      provider: 'antigravity',
      cwd: '/w/app',
      additionalDirectories: ['/w/shared', '  ', '/w/docs'],
      features: [{ id: 'sandbox', label: 'Sandbox', type: 'toggle', value: true, options: [] }],
    })
    expect(agent?.additionalDirectories).toEqual(['/w/shared', '/w/docs'])
    expect(agent?.features).toEqual([
      { id: 'sandbox', label: 'Sandbox', description: '', type: 'toggle', value: true, options: [] },
    ])
  })
})
