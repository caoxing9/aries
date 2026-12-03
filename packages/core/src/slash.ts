// Claude Code's own slash commands in Aries.
// An agent runs headless: the commands that print something (`/compact`,
// `/context`, `/cost`, the user's own commands and skills) go to it as they
// are; the ones that open Claude Code's interactive screens (`/model`,
// `/mcp`, `/permissions`…) are Aries's to do: its own screens where it has
// them, else a terminal running `claude` with the command; the few with no
// place here leave the suggestions.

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
  | { kind: 'handoff' }
  | { kind: 'delegate'; prompt?: string }
  | { kind: 'review-with'; prompt?: string }
  | { kind: 'terminal'; command: string }

/** Built-in Aries orchestration slash commands surfaced in `/` autocomplete across every provider. */
export const ORCHESTRATION_SLASH_COMMANDS: ReadonlyArray<{
  name: string
  description: string
  hint: string
  skill: false
}> = [
  {
    name: 'handoff',
    description: 'Switch model in place or in a clean chat',
    hint: '',
    skill: false,
  },
  {
    name: 'delegate',
    description: 'Delegate a parallel subtask (isolated worktree)',
    hint: '<task>',
    skill: false,
  },
  {
    name: 'review-with',
    description: 'Review uncommitted changes with another model',
    hint: '[focus]',
    skill: false,
  },
  {
    name: 'btw',
    description: 'Read-only side question without polluting thread',
    hint: '<question>',
    skill: false,
  },
]

/** Claude Code's command that shows a plan's banked limit resets and uses one. */
export const LIMIT_RESET = 'limit-reset'

/** The commands that open Claude Code's own screens, done in a terminal. */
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

/** The commands with no place in Aries (its own terminal, editor and window take care of them). */
const HIDDEN = ['vim', 'terminal-setup', 'ide', 'exit', 'quit', 'theme', 'statusline', 'output-style', 'upgrade']

/** The command a message is, alone: `/name` and nothing else but spaces. */
function commandOf(text: string): string | null {
  const t = text.trim()
  if (!t.startsWith('/')) return null
  const name = t.slice(1)
  return name && /^[A-Za-z0-9:-]+$/.test(name) ? name : null
}

/** Whether `provider` is a Claude Code provider (or omitted for backward compatibility). */
function isClaude(provider?: string): boolean {
  if (!provider) return true
  const p = provider.toLowerCase()
  return !p.startsWith('antigravity') && !p.startsWith('codex') && !p.startsWith('gemini') && !p.startsWith('grok')
}

/** Whether `provider` is an Antigravity provider. */
function isAntigravity(provider?: string): boolean {
  return !!provider && provider.toLowerCase().startsWith('antigravity')
}

/** What Aries does for message `text` when it is one of the commands it takes; null: it goes to the agent. */
export function native(text: string, provider?: string): Native | null {
  const trimmed = text.trim()
  const btw = /^\/btw(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (btw) return { kind: 'btw', prompt: btw[1]?.trim() || undefined }
  const delegate = /^\/delegate(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (delegate) return { kind: 'delegate', prompt: delegate[1]?.trim() || undefined }
  const reviewWith = /^\/review-with(?:\s+([\s\S]+))?$/i.exec(trimmed)
  if (reviewWith) return { kind: 'review-with', prompt: reviewWith[1]?.trim() || undefined }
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

/** Whether command `name` (without its slash) leaves the suggestions. */
export const hidden = (name: string): boolean => HIDDEN.includes(name.toLowerCase())

/** What the suggestion of command `name` says it does here (English; shown through `t`). */
export function hint(name: string, provider?: string): string | null {
  const n = native(`/${name}`, provider)
  if (!n) return null
  return n.kind === 'terminal' ? 'Opens a terminal running claude' : 'Opens in Aries'
}

/** The line typed into a workspace terminal for `command`. */
export const terminalLine = (command: string): string => `claude /${command}\r`
