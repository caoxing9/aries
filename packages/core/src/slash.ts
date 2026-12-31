export type Native =
  | { kind: 'model' }
  | { kind: 'permissions' }
  | { kind: 'clear' }
  | { kind: 'resume' }
  | { kind: 'usage' }
  | { kind: 'status' }
  | { kind: 'config' }
  | { kind: 'memory' }
  | { kind: 'mcp' }
  | { kind: 'btw'; prompt?: string }
  | { kind: 'review'; prompt?: string }
  | { kind: 'handoff' }
  | { kind: 'delegate'; prompt?: string }
  | { kind: 'review-with'; prompt?: string }
  | { kind: 'terminal'; command: string }

export const ORCHESTRATION_SLASH_COMMANDS: ReadonlyArray<{
  name: string
  description: string
  hint: string
  skill: false
}> = [
  {
    name: 'btw',
    description: 'Side question without polluting thread',
    hint: '<question>',
    skill: false,
  },
]

export const REVIEW_SLASH_COMMAND = {
  name: 'review',
  description: 'Review current changes',
  hint: '[focus]',
  skill: false as const,
}

export const LIMIT_RESET = 'limit-reset'

const IN_TERMINAL = [
  'agents',
  'hooks',
  'plugin',
  'plugins',
  'login',
  'logout',
  'doctor',
  'install-github-app',
  LIMIT_RESET,
]

const HIDDEN = [
  'vim',
  'terminal-setup',
  'ide',
  'exit',
  'quit',
  'theme',
  'statusline',
  'output-style',
  'upgrade',
  'handoff',
  'delegate',
  'review-with',
]

function commandOf(text: string): string | null {
  const t = text.trim()
  if (!t.startsWith('/')) return null
  const name = t.slice(1)
  return name && /^[A-Za-z0-9:-]+$/.test(name) ? name : null
}

function isClaude(provider?: string): boolean {
  if (!provider) return true
  const p = provider.toLowerCase()
  return (
    !p.startsWith('antigravity') &&
    !p.startsWith('codex') &&
    !p.startsWith('gemini') &&
    !p.startsWith('grok') &&
    !p.startsWith('dsh')
  )
}

function isCodex(provider?: string): boolean {
  return !!provider && provider.toLowerCase().startsWith('codex')
}

function isAntigravity(provider?: string): boolean {
  return !!provider && provider.toLowerCase().startsWith('antigravity')
}

export function supportsAriesReview(
  provider?: string,
  providerCommands?: readonly (string | { name: string })[],
): boolean {
  if (!provider || isClaude(provider) || isCodex(provider) || !Array.isArray(providerCommands)) return false
  return !providerCommands.some((c) => (typeof c === 'string' ? c : c.name).toLowerCase() === 'review')
}

export function native(
  text: string,
  provider?: string,
  providerCommands?: readonly (string | { name: string })[],
): Native | null {
  const trimmed = text.trim()
  const btw = /^\/btw(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (btw) return { kind: 'btw', prompt: btw[1]?.trim() || undefined }
  const delegate = /^\/delegate(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (delegate) return { kind: 'delegate', prompt: delegate[1]?.trim() || undefined }
  const reviewWith = /^\/review-with(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (reviewWith) return { kind: 'review-with', prompt: reviewWith[1]?.trim() || undefined }
  const review = /^\/review(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (review && supportsAriesReview(provider, providerCommands)) {
    return { kind: 'review', prompt: review[1]?.trim() || undefined }
  }
  const name = commandOf(trimmed)?.toLowerCase()
  if (!name) return null
  switch (name) {
    case 'model':
      return { kind: 'model' }
    case 'permissions':
    case 'allowed-tools':
      return { kind: 'permissions' }
    case 'clear':
    case 'new':
    case 'reset':
      return { kind: 'clear' }
    case 'resume':
    case 'continue':
      return { kind: 'resume' }
    case 'usage':
      return { kind: 'usage' }
    case 'status':
      return { kind: 'status' }
    case 'config':
    case 'settings':
      return { kind: 'config' }
    case 'memory':
      return { kind: 'memory' }
    case 'handoff':
      return { kind: 'handoff' }
    case 'mcp':
      return isClaude(provider) || isAntigravity(provider) ? { kind: 'mcp' } : null
    default:
      return isClaude(provider) && IN_TERMINAL.includes(name) ? { kind: 'terminal', command: name } : null
  }
}

export const hidden = (name: string): boolean => HIDDEN.includes(name.toLowerCase())

export function hint(
  name: string,
  provider?: string,
  providerCommands?: readonly (string | { name: string })[],
): string | null {
  const n = native(`/${name}`, provider, providerCommands)
  if (!n) return null
  return n.kind === 'terminal' ? 'Opens a terminal running claude' : 'Opens in Aries'
}

export const terminalLine = (command: string): string => `claude /${command}\r`
