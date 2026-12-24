import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/store/app', () => {
  const state = {
    view: { kind: 'workspace', workspaceId: 'ws-1', agentId: 'agent-1' },
    agents: { 'agent-1': { cwd: '/repo' } },
    workspaces: {},
  }
  const useApp = Object.assign(<T>(selector?: (value: typeof state) => T) => (selector ? selector(state) : state), {
    getState: () => state,
  })
  return { useApp }
})

vi.mock('@/store/settings', () => ({
  useSettings: <T>(selector: (value: { codeTheme: string }) => T) => selector({ codeTheme: 'github' }),
}))

vi.mock('../github/store', () => ({
  openPullRequestInApp: vi.fn(),
  useInbox: <T>(selector: (value: { data: Record<string, unknown> }) => T) => selector({ data: {} }),
  viewKey: (repo: string, number: number) => `${repo}#${number}`,
}))

vi.mock('./store', () => ({
  openPath: vi.fn(),
  openWebLink: vi.fn(),
  showPathBeside: vi.fn(),
  statPaths: vi.fn(),
  useTimelineUi: <T>(selector: (value: { stats: Record<string, unknown> }) => T) => selector({ stats: {} }),
}))

vi.mock('./Cards', () => ({
  FileContextMenu: ({ children }: { children: unknown }) => children,
}))

import { Markdown } from './Markdown'

describe('Markdown PR autolinks', () => {
  it('keeps adjacent Chinese text outside a bare GitHub PR link', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '- **PR**： https://github.com/caoxing9/aries/pull/570（已 squash 合并',
      }),
    )

    expect(html).toContain('data-testid="pr-chip"')
    expect(html).toContain('（已 squash 合并')
    expect(html).not.toContain('href="https://github.com/caoxing9/aries/pull/570（已"')
  })
})
