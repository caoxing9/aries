// Claude Code's own slash commands in Sophon, as the NSH app's `slash.rs`.
// An agent runs headless: the commands that print something (`/compact`,
// `/context`, `/cost`, the user's own commands and skills) go to it as they
// are; the ones that open Claude Code's interactive screens (`/model`,
// `/mcp`, `/permissions`…) are Sophon's to do: its own screens where it has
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
  | { kind: 'terminal'; command: string }

/** Claude Code's command that shows a plan's banked limit resets and uses one. */
export const LIMIT_RESET = 'limit-reset'

/** The commands that open Claude Code's own screens, done in a terminal. */
const IN_TERMINAL = ['agents', 'hooks', 'plugin', 'plugins', 'login', 'logout', 'doctor', 'install-github-app', LIMIT_RESET]

/** The commands with no place in Sophon (its own terminal, editor and window take care of them). */
const HIDDEN = ['vim', 'terminal-setup', 'ide', 'exit', 'quit', 'theme', 'statusline', 'output-style', 'upgrade']

/** The command a message is, alone: `/name` and nothing else but spaces. */
function commandOf(text: string): string | null {
  const t = text.trim()
  if (!t.startsWith('/')) return null
  const name = t.slice(1)
  return name && /^[A-Za-z0-9:-]+$/.test(name) ? name : null
}

/** What Sophon does for message `text` when it is one of the commands it takes; null: it goes to the agent. */
export function native(text: string): Native | null {
  const name = commandOf(text)?.toLowerCase()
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
    case 'mcp':
      return { kind: 'mcp' }
    default:
      return IN_TERMINAL.includes(name) ? { kind: 'terminal', command: name } : null
  }
}

/** Whether command `name` (without its slash) leaves the suggestions. */
export const hidden = (name: string): boolean => HIDDEN.includes(name.toLowerCase())

/** What the suggestion of command `name` says it does here (English; shown through `t`). */
export function hint(name: string): string | null {
  const n = native(`/${name}`)
  if (!n) return null
  return n.kind === 'terminal' ? 'Opens a terminal running claude' : 'Opens in Sophon'
}

/** The line typed into a workspace terminal for `command`. */
export const terminalLine = (command: string): string => `claude /${command}\r`
