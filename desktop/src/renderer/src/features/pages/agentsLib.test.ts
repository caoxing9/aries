// The Agents settings' rules.
import { describe, expect, it } from 'vitest'
import type { Provider } from '@aries/core/model'
import {
  absoluteDir,
  accentOf,
  accountIdAndDir,
  accountPatch,
  agyPatch,
  agyProblem,
  allowAutoRouteOf,
  allowAutoRoutePatch,
  createdByAries,
  defaultDir,
  defaultModelOf,
  defaultModelPatch,
  familyOf,
  forbiddenModel,
  homeFromConfigDir,
  PRESETS,
  presetWithModels,
  toggleModel,
  dshEndpointOf,
  dshEndpointPatch,
  dshEndpointProblem,
  keyInstancePatch,
  keyInstanceProblem,
  loginCommand,
  nativeClaude,
  newer,
  newId,
  orchestrationNoteOf,
  orchestrationNotePatch,
  orchestrationTargetOf,
  orchestrationTargetPatch,
  parseModels,
  sameFolder,
  throughGateway,
  versionOf,
  fullVersionOf,
} from './agentsLib'
import { luminance, mix, parseHex, themeCss } from './look'

const provider = (models: [string, string][]): Provider => ({
  id: 'p',
  label: 'P',
  status: 'ready',
  enabled: true,
  models: models.map(([id, description]) => ({ id, label: id, description, isDefault: false, thinking: [] })),
  modes: [],
})

describe('agents', () => {
  it('names new providers', () => {
    expect(newId('Work', 'claude', ['work'])).toBe('work-2')
    expect(newId('  My Team!  ', 'claude', [])).toBe('my-team')
    expect(newId('工作', 'acct', [])).toBe('acct')
    expect(newId('2nd', 'codex', [])).toBe('codex-2nd')
    expect(newId('Claude', 'claude', [])).toBe('claude-2')
    expect(newId('', 'claude', [])).toBe('claude-2')
  })

  it('makes folders absolute on the host', () => {
    expect(absoluteDir('~/.claude-work', '/Users/me')).toBe('/Users/me/.claude-work')
    expect(absoluteDir('/srv/claude/', null)).toBe('/srv/claude')
    expect(absoluteDir('~/.claude-work', null)).toBeNull()
    expect(absoluteDir('relative', '/Users/me')).toBeNull()
    expect(absoluteDir('~/', '/Users/me')).toBeNull()
    expect(homeFromConfigDir('/Users/me/.claude')).toBe('/Users/me')
  })

  it('suggests a folder no account uses', () => {
    expect(accountIdAndDir('claude', '', ['claude'], null, '/h')).toEqual(['claude-2', '~/.claude-claude-2'])
    const cfg = { providers: { a: { extends: 'claude', env: { CLAUDE_CONFIG_DIR: '/h/.claude-work' } } } }
    expect(accountIdAndDir('claude', 'Work', [], cfg, '/h')).toEqual(['work', '~/.claude-work-2'])
    expect(defaultDir('antigravity', 'work')).toBe('~/.aries/providers/antigravity/work')
    expect(sameFolder(cfg, 'claude', '/h/.claude-work/')).toBe('a')
    expect(sameFolder(cfg, 'codex', '/h/.claude-work')).toBeNull()
    // Grok Build's other accounts: a `GROK_HOME` of their own beside `~/.grok`.
    expect(accountIdAndDir('grok', 'Work', ['grok'], null, '/h')).toEqual(['work', '~/.grok-work'])
    const grok = { providers: { g: { extends: 'grok', env: { GROK_HOME: '/h/.grok-work' } } } }
    expect(accountIdAndDir('grok', 'Work', [], grok, '/h')).toEqual(['work', '~/.grok-work-2'])
    expect(sameFolder(grok, 'grok', '/h/.grok-work')).toBe('g')
  })

  it('writes patches', () => {
    expect(accountPatch('cx', 'codex', 'Cx', '/h/.codex-cx')).toEqual({
      providers: {
        cx: { extends: 'codex', label: 'Cx', description: 'Added by Aries', env: { CODEX_HOME: '/h/.codex-cx' } },
      },
    })
    expect(loginCommand('claude', '/Users/me/.claude-work')).toBe(
      'CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login',
    )
    expect(loginCommand('codex', '/a b')).toBe("mkdir -p '/a b' && CODEX_HOME='/a b' codex login")
    expect(loginCommand('gemini', '/h/g')).toBe('mkdir -p /h/g && GEMINI_CLI_HOME=/h/g gemini')
    expect(loginCommand('grok', '/h/.grok-work')).toBe('GROK_HOME=/h/.grok-work grok login')
    expect(accountPatch('work', 'grok', 'Grok Build (Work)', '/h/.grok-work')).toEqual({
      providers: {
        work: {
          extends: 'grok',
          label: 'Grok Build (Work)',
          description: 'Added by Aries',
          env: { GROK_HOME: '/h/.grok-work' },
        },
      },
    })
    const agy = loginCommand('antigravity', '/h/.aries/providers/antigravity/w')
    expect(agy).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1')
    expect(
      agy.endsWith('agy acp --gemini-dir /h/.aries/providers/antigravity/w --app-data-dir antigravity-acp --login'),
    ).toBe(true)
    const vertex = agyPatch('v', 'V', '/d', 'agent-platform', 'gk', 'proj', '') as {
      providers: { v: { env: Record<string, string>; gcp: unknown } }
    }
    expect(vertex.providers.v.env.GOOGLE_API_KEY).toBe('gk')
    expect(vertex.providers.v.gcp).toEqual({ project: 'proj', location: 'us-central1' })
    expect(agyProblem('oauth-personal', '', '')).toBeNull()
    expect(agyProblem('gemini-api-key', ' ', '')).not.toBeNull()
    expect(agyProblem('agent-platform', '', 'proj')).toBeNull()
  })

  it('adds an endpoint on a key', () => {
    const k = {
      label: 'GLM',
      base: 'claude' as const,
      baseUrl: 'https://api.z.ai/api/anthropic',
      key: 'sk',
      models: parseModels('glm-5, glm-4\nglm-5'),
      extraEnv: [],
      claudeDir: '/h/.claude-glm',
    }
    expect(k.models).toEqual([
      ['glm-5', 'glm-5'],
      ['glm-4', 'glm-4'],
    ])
    expect(keyInstanceProblem(k)).toBeNull()
    expect(keyInstanceProblem({ ...k, baseUrl: 'ftp://x' })).toBe('The endpoint is a URL starting with https://')
    const patch = keyInstancePatch('glm', k) as { providers: { glm: Record<string, unknown> } }
    expect(patch.providers.glm.env).toEqual({
      ANTHROPIC_BASE_URL: k.baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'sk',
      CLAUDE_CONFIG_DIR: '/h/.claude-glm',
    })
    expect(patch.providers.glm.disallowedTools).toEqual(['WebSearch'])
  })

  it('gives a preset the models a proxy lists, without the settings that name others', () => {
    const p = PRESETS.find((x) => x.id === 'deepseek')!
    expect(presetWithModels(p, [])).toEqual({ models: p.models, extraEnv: p.extraEnv })
    const own = presetWithModels(p, parseModels('deepseek-v4-pro, gw/other'))
    expect(own.models).toEqual([
      ['deepseek-v4-pro[1m]', 'DeepSeek V4 Pro'],
      ['gw/other', 'gw/other'],
    ])
    expect(own.extraEnv.map(([n]) => n)).toEqual([
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'CLAUDE_CODE_EFFORT_LEVEL',
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    ])
  })

  it('puts a model in the typed list, or takes it out', () => {
    expect(toggleModel('a, b', 'c')).toBe('a, b, c')
    expect(toggleModel('a b\nc', 'b')).toBe('a, c')
    expect(toggleModel('', 'a')).toBe('a')
  })

  it('adds DeepSeek as Claude Code on its endpoint, web search left on', () => {
    const p = PRESETS.find((x) => x.id === 'deepseek')!
    const k = { ...p, key: ' sk-d ', claudeDir: '/h/.claude-deepseek' }
    expect(keyInstanceProblem(k)).toBeNull()
    const patch = keyInstancePatch('deepseek', k) as { providers: { deepseek: Record<string, any> } }
    const added = patch.providers.deepseek
    expect(added.extends).toBe('claude')
    expect(added.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-d',
      CLAUDE_CONFIG_DIR: '/h/.claude-deepseek',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash',
    })
    expect(added.models[0]).toEqual({ id: 'deepseek-flash[1m]', label: 'DeepSeek Flash', isDefault: true })
    expect(added.disallowedTools).toBeUndefined()
  })

  it("sets DeepSeek Harness's endpoint and key", () => {
    expect(dshEndpointOf(null, 'dsh')).toEqual({ baseUrl: '', hasKey: false })
    expect(dshEndpointProblem('', '', false)).toBe('Paste the API key')
    expect(dshEndpointProblem('api.deepseek.com', 'sk', false)).toBe('The endpoint is a URL starting with https://')
    expect(dshEndpointProblem('', '', true)).toBeNull()
    expect(dshEndpointPatch('dsh', ' https://gw.example/v1/ ', ' sk-1 ')).toEqual({
      providers: { dsh: { env: { DEEPSEEK_BASE_URL: 'https://gw.example/v1', DEEPSEEK_API_KEY: 'sk-1' } } },
    })
    // No endpoint is DeepSeek's own; no key typed keeps the one saved.
    expect(dshEndpointPatch('dsh', '', '')).toEqual({ providers: { dsh: { env: { DEEPSEEK_BASE_URL: null } } } })
    const config = { providers: { dsh: { env: { DEEPSEEK_API_KEY: 'sk', DEEPSEEK_BASE_URL: 'https://gw.example' } } } }
    expect(dshEndpointOf(config, 'dsh')).toEqual({ baseUrl: 'https://gw.example', hasKey: true })
  })

  it('tells gateways, native Claude and what Aries added', () => {
    expect(throughGateway(provider([['claude-opus-5', 'Opus 5']]), 'claude')).toBe(false)
    expect(throughGateway(provider([['teable/gpt-5.6-sol', '']]), 'codex')).toBe(true)
    expect(throughGateway(provider([['gpt', 'GPT · Copilot via Magpie']]), 'codex')).toBe(true)
    expect(throughGateway(provider([['anthropic/claude', '']]), 'opencode')).toBe(false)
    const cfg = {
      providers: {
        work: { extends: 'claude', description: 'Added by Aries', accentColor: '#2563eb' },
        zai: { extends: 'claude', env: { ANTHROPIC_BASE_URL: 'x' } },
      },
    }
    expect(nativeClaude('claude', null)).toBe(true)
    expect(nativeClaude('work', cfg)).toBe(true)
    expect(nativeClaude('zai', cfg)).toBe(false)
    expect(familyOf(cfg, 'zai')).toBe('claude')
    expect(createdByAries(cfg, 'work')).toBe(true)
    expect(createdByAries(cfg, 'zai')).toBe(false)
    expect(accentOf(cfg, 'work')).toBe('#2563eb')
    expect(forbiddenModel('codex/claude-opus', '')).toBe(true)
    expect(forbiddenModel('codex/gpt-5', 'GPT 5')).toBe(false)
  })

  it('reads and compares versions', () => {
    expect(versionOf('2.1.321 (Claude Code)')).toBe('2.1.321')
    expect(versionOf('codex-cli 0.171.0-alpha.13.2')).toBe('0.171.0')
    expect(versionOf('1.5.25,4542227695927296')).toBe('1.5.25')
    expect(versionOf('v1.2.3')).toBe('1.2.3')
    expect(newer('0.163.0', '0.166.0')).toBe(true)
    expect(newer('1.5.25', '1.5.27')).toBe(true)
    expect(newer('2.1.322', '2.1.322')).toBe(false)
    expect(newer('0.10.0', '0.9.9')).toBe(false)
  })

  it('weighs a pre-release as before its release, and against itself as the same', () => {
    expect(fullVersionOf('0.3.0-rc.3')).toBe('0.3.0-rc.3')
    expect(fullVersionOf('codex-cli 0.171.0-alpha.13.2')).toBe('0.171.0-alpha.13.2')
    expect(fullVersionOf('2.1.321 (Claude Code)')).toBe('2.1.321')
    expect(fullVersionOf('1.2.3-linux-x64')).toBe('1.2.3')
    expect(newer('0.3.0-rc.3', '0.3.0-rc.3')).toBe(false)
    expect(newer('0.3.0-rc.2', '0.3.0-rc.3')).toBe(true)
    expect(newer('0.3.0-rc.3', '0.3.0-rc.10')).toBe(true)
    expect(newer('0.3.0-rc.3', '0.3.0')).toBe(true)
    expect(newer('0.3.0', '0.3.0-rc.3')).toBe(false)
    expect(newer('0.2.9', '0.3.0-rc.3')).toBe(true)
  })

  it('reads and patches per-provider defaults, auto-routing, notes, and orchestration targets', () => {
    const cfg = {
      providers: {
        codex: {
          defaultModel: 'gpt-5.4',
          defaultThinking: 'high',
          allowAutoRoute: false,
          orchestrationNote: 'Strict review only',
        },
      },
      orchestration: {
        reviewDefault: { provider: 'codex', model: 'gpt-5.4' },
        sideChatDefault: { provider: 'claude', model: null },
      },
    }
    expect(defaultModelOf(cfg, 'codex')).toEqual({ model: 'gpt-5.4', thinking: 'high' })
    expect(defaultModelOf(cfg, 'claude')).toEqual({ model: null, thinking: null })
    expect(defaultModelPatch('codex', 'gpt-5.4', 'high')).toEqual({
      providers: { codex: { defaultModel: 'gpt-5.4', defaultThinking: 'high' } },
    })
    expect(defaultModelPatch('codex', null, 'high')).toEqual({
      providers: { codex: { defaultModel: null, defaultThinking: null } },
    })

    expect(allowAutoRouteOf(cfg, 'codex')).toBe(false)
    expect(allowAutoRouteOf(cfg, 'claude')).toBe(true)
    expect(allowAutoRoutePatch('codex', true)).toEqual({ providers: { codex: { allowAutoRoute: true } } })

    expect(orchestrationNoteOf(cfg, 'codex')).toBe('Strict review only')
    expect(orchestrationNotePatch('codex', '  ')).toEqual({ providers: { codex: { orchestrationNote: null } } })

    expect(orchestrationTargetOf(cfg, 'reviewDefault')).toEqual({ provider: 'codex', model: 'gpt-5.4' })
    expect(orchestrationTargetOf(cfg, 'sideChatDefault')).toEqual({ provider: 'claude' })
    expect(orchestrationTargetPatch('reviewDefault', { provider: 'claude' })).toEqual({
      orchestration: { reviewDefault: { provider: 'claude', model: null } },
    })
    expect(orchestrationTargetPatch('reviewDefault', null)).toEqual({
      orchestration: { reviewDefault: null },
    })
  })
})

describe('look', () => {
  it('mixes colours', () => {
    expect(mix(0x000000, 0xffffff, 0.5)).toBe(0x808080)
    expect(parseHex('#abc')).toBe(0xaabbcc)
    expect(parseHex('nope')).toBeNull()
    expect(luminance(0xffffff)).toBeCloseTo(1)
  })

  it('makes a theme', () => {
    expect(themeCss({ preset: '', background: null, accent: null }).css).toBe('')
    const graphite = themeCss({ preset: 'graphite', background: null, accent: null })
    expect(graphite.css).toContain('--background:#ffffff')
    expect(graphite.css).toContain('--primary:#339cff')
    // A dark background of one's own: dark.
    expect(themeCss({ preset: '', background: '#101418', accent: null }).scheme).toBe('dark')
    expect(themeCss({ preset: '', background: '#f7f5ef', accent: null }).scheme).toBe('light')
  })
})
