import { describe, expect, it } from 'vitest'
import {
  claudeConfigured,
  codexCatalogClient,
  codexCatalogPath,
  codexConfigured,
  type LocalModel,
  parseClaude,
  parseCodex,
  withConfigured,
} from './models'
import { mcpServers, serverLabel } from './mcp'

describe('the models agents keep on the computer', () => {
  it("reads Claude Code's catalog in its order, with its main section and levels", () => {
    const list = parseClaude(`{"catalog":{"config":{"models":[
      {"id":"claude-opus-5-5","name":"Opus 5.5","section":"main","thinking":{"effort_options":[
        {"id":"low","name":"Low"},{"id":"medium","name":"Medium","badge":{"message":"Recommended"}},{"id":"xhigh","name":"Extra"}]}},
      {"id":"claude-fable-5-2","name":"Fable 5.2","section":"main"},
      {"id":"claude-opus-5","name":"Opus 5","section":"overflow"},
      {"name":"no id"}]}}}`)
    expect(list?.map((m) => [m.id, m.main])).toEqual([
      ['claude-opus-5-5', true],
      ['claude-fable-5-2', true],
      ['claude-opus-5', false],
    ])
    expect(list?.[0].thinking).toEqual([
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['xhigh', 'Extra'],
    ])
    expect(list?.[0].defaultThinking).toBe('medium')
    expect(parseClaude('{}')).toBeNull()
  })

  it("reads Codex's shown models by priority", () => {
    const list = parseCodex(`{"models":[
      {"slug":"gpt-6-sol","display_name":"GPT-6-Sol","visibility":"list","priority":5,"default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low","description":""},{"effort":"high"},{"effort":"xhigh","description":"Extra high reasoning depth"},{"effort":"max"}]},
      {"slug":"codex-auto-review","display_name":"Codex Auto Review","visibility":"hide","priority":1},
      {"slug":"gpt-6.1-sol","display_name":"GPT-6.1-Sol","visibility":"list","priority":1,"service_tiers":[{"id":"priority","name":"Fast","description":"2x speed"},{"id":"ultrafast","name":"Ultrafast"}]}]}`)
    expect(list?.map((m) => m.id)).toEqual(['gpt-6.1-sol', 'gpt-6-sol'])
    expect(list?.[1].thinking).toEqual([
      ['low', 'Low'],
      ['high', 'High'],
      ['xhigh', 'Extra high'],
      ['max', 'Max'],
    ])
    expect(list?.[1].thinkingNotes).toEqual({ xhigh: 'Extra high reasoning depth' })
    expect(list?.[0].thinkingNotes).toBeUndefined()
    expect(list?.[0].speeds).toEqual([
      ['priority', 'Fast', '2x speed'],
      ['ultrafast', 'Ultrafast', ''],
    ])
    expect(list?.[1].speeds).toBeUndefined()
    expect(codexCatalogClient('{"client_version":"0.171.0","models":[]}')).toBe('0.171.0')
    expect(codexCatalogPath('', '/h/.codex', '/h')).toBe('/h/.codex/models_cache.json')
    expect(codexCatalogPath('model_catalog_json = "/a/b.json"\n', '/h/.codex', '/h')).toBe('/a/b.json')
    expect(codexCatalogPath("model_catalog_json='cat.json'", '/h/.codex', '/h')).toBe('/h/.codex/cat.json')
  })

  it('offers the models a switched agent names first', () => {
    const settings = `{"env":{"ANTHROPIC_BASE_URL":"https://example.test","ANTHROPIC_MODEL":"glm-4.6","ANTHROPIC_DEFAULT_SONNET_MODEL":"glm-4.6","ANTHROPIC_DEFAULT_HAIKU_MODEL":"glm-4.5-air"}}`
    const [configured, another] = claudeConfigured(settings)
    expect(another).toBe(true)
    expect(configured.map((m) => m.id)).toEqual(['glm-4.6', 'glm-4.5-air'])
    const own = (id: string): LocalModel => ({ id, name: id, main: true, thinking: [['high', 'High']] })
    expect(withConfigured(configured, [own('claude-opus')], another)?.map((m) => [m.id, m.main])).toEqual([
      ['glm-4.6', true],
      ['glm-4.5-air', true],
      ['claude-opus', false],
    ])
    expect(withConfigured([], null, false)).toBeNull()
    const codex = codexConfigured(
      'model = "deepseek-chat" # switched\nmodel_reasoning_effort = "high"\n\n[x]\nmodel = "no"\n',
    )
    expect([codex?.id, codex?.defaultThinking, codex?.thinking.length]).toEqual(['deepseek-chat', 'high', 3])
    expect(codexConfigured('[profiles.a]\nmodel = "p"\n')).toBeNull()
  })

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
