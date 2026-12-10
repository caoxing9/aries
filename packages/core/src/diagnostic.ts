// What `provider_diagnostic_request` says about a provider (its version,
// where its CLI is, the account it is signed in with), shared by Desktop and Mobile.

type Json = Record<string, unknown>

const o = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const s = (v: unknown, key: string): string | undefined => {
  const x = o(v)[key]
  return typeof x === 'string' ? x : undefined
}
const filled = (x: string | undefined): string | undefined => (x && x.trim() ? x : undefined)

/** The account a provider is signed in with. */
export interface Login {
  signedIn: boolean
  /** `authenticated`, `unauthenticated` or `unknown`, when reported. */
  status?: string
  method?: string
  email?: string
  /** Readable already: `Max 20x`. */
  plan?: string
  /** The day it expires: `2026-11-29`. */
  expires?: string
  /** Where the CLI keeps its sign-in (`/Users/me/.claude`). */
  configDir?: string
}

/** What `provider_diagnostic_request` tells about a provider. */
export interface Diagnostic {
  version?: string
  /** The program the service runs. */
  path?: string
  /** The folder the CLI keeps its files in. */
  files?: string
  endpoint?: string
  login?: Login
  error?: string
  /** The whole text, for the details. */
  text?: string
}

/** Reads a diagnostic: a title line, then `  Label: value` rows whose value may run over more lines. */
export function parseDiagnostic(text: string): Diagnostic & { text: string } {
  const rows: [string, string][] = []
  const lines = text.split('\n')
  for (const line of lines.slice(1)) {
    const m = /^ {2}([A-Z][A-Za-z0-9 -]*):\s?(.*)$/.exec(line)
    if (m) rows.push([m[1], m[2]])
    else if (rows.length) rows[rows.length - 1][1] += `\n${line}`
  }
  const get = (label: string) => rows.find(([l]) => l === label)?.[1]
  const firstLine = (v: string | undefined) => v?.split('\n')[0].trim() ?? ''
  const pathLike = (p: string) => (p.startsWith('/') || p.includes(':\\') ? p : undefined)
  const version = firstLine(get('Version'))
  // A row-less text says why on its second line: "Not installed on this host".
  const plain = rows.length === 0 ? lines.slice(1).join(' ').trim() : ''
  return {
    version: version && version !== 'unknown' && version !== 'did not answer' ? cleanVersion(version) : undefined,
    path: pathLike(firstLine(get('Resolved path') ?? get('Binary'))),
    files: pathLike(firstLine(get('Files'))),
    endpoint: filled(firstLine(get('Endpoint'))),
    login: parseLogin(get('Auth')),
    error: filled(get('Error')?.trim()) ?? filled(plain),
    text,
  }
}

/** The number out of `2.1.321 (Claude Code)`, `codex-cli 0.163.0`, `opencode v2.0.25`. */
function cleanVersion(v: string): string {
  return (
    v
      .split(/\s+/)
      .map((w) => w.replace(/^v/, ''))
      .find((w) => /^\d/.test(w) && w.includes('.')) ?? v
  )
}

function parseLogin(value: string | undefined): Login | undefined {
  if (!value) return undefined
  let json: unknown
  try {
    json = JSON.parse(value.trim())
  } catch {
    return undefined
  }
  const signedIn = o(json).loggedIn
  if (typeof signedIn !== 'boolean') return undefined
  const t = (k: string) => filled(s(json, k)?.trim())
  const plan = t('planTier') ?? t('subscriptionType')
  const words = plan?.replace(/[_-]/g, ' ')
  return {
    signedIn,
    status: t('authStatus'),
    method: t('authMethod'),
    email: t('email')?.includes('@') ? t('email') : undefined,
    plan: words ? words.charAt(0).toUpperCase() + words.slice(1) : undefined,
    expires: /^\d{4}-\d{2}-\d{2}/.test(t('loginExpiresAt') ?? '') ? t('loginExpiresAt')!.slice(0, 10) : undefined,
    configDir: t('configDirectory'),
  }
}

/** How an account signs in, in English (translated where shown). */
export function methodLabel(method: string | undefined): string | undefined {
  switch (method) {
    case 'claude.ai':
      return 'Claude account'
    case 'chatgpt':
      return 'ChatGPT account'
    case 'api_key':
    case 'apiKey':
      return 'API key'
    case 'oauth-personal':
      return 'Google account'
    case 'gemini-api-key':
      return 'Gemini API key'
    case 'oauth-business':
      return 'Gemini Enterprise'
    case 'agent-platform':
      return 'Agent Platform'
    // Grok Build's, as `grok models` says it.
    case 'grok.com':
      return 'Grok account'
    case 'xai-api-key':
      return 'xAI API key'
    case 'deployment-key':
      return 'Deployment key'
    default:
      return method
  }
}
