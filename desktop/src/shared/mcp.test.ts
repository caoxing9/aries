import { describe, expect, it } from 'vitest'
import { mcpServers, serverLabel } from './mcp'

describe('mcp server parsing', () => {
  it("reads the MCP servers from Claude Code's answer", () => {
    const list = mcpServers({
      mcpServers: [
        {
          name: 'plugin:posthog:posthog',
          status: 'needs-auth',
          scope: 'dynamic',
          config: { type: 'http', url: 'https://mcp.posthog.com/mcp' },
        },
        {
          name: 'playwright',
          status: 'connected',
          scope: 'user',
          config: { command: 'npx', args: ['@playwright/mcp@latest', '--isolated'] },
          tools: [{ name: 'browser_click' }, { name: 'browser_close' }],
        },
        { name: 'x', status: 'failed', error: 'ENOENT' },
        { status: 'connected' },
      ],
    })
    expect(list).toEqual([
      {
        name: 'plugin:posthog:posthog',
        status: 'needs-auth',
        scope: 'dynamic',
        target: 'https://mcp.posthog.com/mcp',
        tools: null,
        error: '',
      },
      {
        name: 'playwright',
        status: 'connected',
        scope: 'user',
        target: 'npx @playwright/mcp@latest --isolated',
        tools: 2,
        error: '',
      },
      { name: 'x', status: 'failed', scope: '', target: '', tools: null, error: 'ENOENT' },
    ])
    expect(mcpServers({ mcpServers: [] })).toEqual([])
    expect(mcpServers(undefined)).toBeNull()
    expect(serverLabel('plugin:posthog:posthog')).toBe('posthog')
    expect(serverLabel('cloudflare-api')).toBe('cloudflare-api')
  })
})
