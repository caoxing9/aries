import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const { highlightCodeHtmlMock, highlightCodeHtmlSyncMock } = vi.hoisted(() => ({
  highlightCodeHtmlMock: vi.fn(async () => '<pre><code>highlighted</code></pre>'),
  highlightCodeHtmlSyncMock: vi.fn((_code: string, _lang: string) => null as string | null),
}))

vi.mock('@/lib/shiki', () => ({
  CODE_THEMES: { github: { bg: null, fg: null } },
  highlightCodeHtmlSync: highlightCodeHtmlSyncMock,
  highlightCodeHtml: highlightCodeHtmlMock,
}))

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

  it('repairs incomplete syntax while streaming and preserves CJK emphasis', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '测试**加粗内容**（说明）与未闭合的**流式',
        streaming: true,
      }),
    )

    expect(html).toContain('<strong>加粗内容</strong>（说明）')
    expect(html).toContain('<strong>流式</strong>')
  })

  it('keeps file:// URLs while neutralizing javascript: URLs', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '[open](file:///tmp/demo.ts) [bad](javascript:alert(1))',
      }),
    )

    expect(html).toContain('href="file:///tmp/demo.ts"')
    expect(html).not.toContain('javascript:')
  })

  it('renders single-line fenced code blocks without a language as CodeBlock', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '```\nhello\n```',
      }),
    )

    expect(html).toContain('<pre ')
    expect(html).toContain('<code>hello</code>')
  })

  it('renders plain pre/code for an incomplete streaming fenced code block without calling Shiki', () => {
    highlightCodeHtmlMock.mockClear()
    highlightCodeHtmlSyncMock.mockReturnValue(null)
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '```ts\nconst answer = 42',
        streaming: true,
      }),
    )

    expect(html).toContain('<pre ')
    expect(html).toContain('<code>const answer = 42</code>')
    expect(highlightCodeHtmlMock).not.toHaveBeenCalled()
  })

  it('uses highlightCodeHtmlSync synchronously for completed fenced code blocks when highlighter is warm', () => {
    highlightCodeHtmlSyncMock.mockReturnValueOnce('<pre class="shiki"><code>const x = 1</code></pre>')
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text: '```ts\nconst x = 1\n```',
      }),
    )

    expect(html).toContain('class="shiki"')
    expect(html).toContain('<code>const x = 1</code>')
  })
})
