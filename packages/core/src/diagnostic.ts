import { t } from './i18n'
import { type Provider, providerAvailable } from './model'

type Json = Record<string, unknown>

const o = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const s = (v: unknown, key: string): string | undefined => {
  const x = o(v)[key]
  return typeof x === 'string' ? x : undefined
}
const filled = (x: string | undefined): string | undefined => (x && x.trim() ? x : undefined)

export interface Login {
  signedIn: boolean
  status?: string
  method?: string
  email?: string
  plan?: string
  expires?: string
  configDir?: string
}

export interface Diagnostic {
  version?: string
  path?: string
  files?: string
  endpoint?: string
  login?: Login
  error?: string
  text?: string
}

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

export type Standing =
  | 'off'
  | 'checking'
  | 'ready'
  | 'authenticated'
  | 'unchecked'
  | 'uncheckedCreds'
  | 'unauthenticated'
  | 'signedOut'
  | 'missing'

export function standingOf(p: Provider, d: Diagnostic | undefined, on = p.enabled): Standing {
  if (!on) return 'off'
  if (p.status === 'loading') return 'checking'
  if (!providerAvailable(p)) return 'missing'
  const l = d?.login
  if (!l) return 'ready'
  if (l.status === 'authenticated') return 'authenticated'
  if (l.status === 'unknown')
    return l.method === 'gemini-api-key' || l.method === 'agent-platform' ? 'uncheckedCreds' : 'unchecked'
  if (l.status === 'unauthenticated') return 'unauthenticated'
  if (!l.signedIn) return 'signedOut'
  return 'ready'
}

export const STANDING_LABEL: Record<Standing, string> = {
  off: 'Disabled',
  checking: 'Checking…',
  ready: 'Ready',
  authenticated: 'Authenticated',
  unchecked: 'Installed · Sign-in not checked',
  uncheckedCreds: 'Configured · Not verified yet',
  unauthenticated: 'Not authenticated',
  signedOut: 'Not signed in',
  missing: 'Unavailable',
}

export function methodName(m: string | undefined): string | undefined {
  const label = methodLabel(m)
  return label ? t(label) : undefined
}
