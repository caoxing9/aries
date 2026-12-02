// Claude Code's MCP servers as `/mcp` shows them:
// as the Agent SDK says them (`mcpServerStatus`), or read from
// `claude mcp list`'s lines (`name: target - ✓ Connected`).

export interface McpServer {
  /** As Claude Code knows it (`plugin:posthog:posthog`). */
  name: string
  /** `connected` | `needs-auth` | `failed` | `pending` | `disabled` */
  status: string
  /** `user`, `project`, `local`, `dynamic` (a plugin's)… */
  scope: string
  /** Its address or command. */
  target: string
  tools: number | null
  error: string
}

/** What to call it: a plugin's server by its plugin (`posthog`). */
export function serverLabel(name: string): string {
  const plugin = name.startsWith('plugin:') ? name.slice(7).split(':')[0] : ''
  return plugin || name
}

/** The servers of `claude mcp list`'s output. */
export function parseMcpList(out: string): McpServer[] {
  const list: McpServer[] = []
  for (const raw of out.split('\n')) {
    const m = /^(.+?): (.+) - ([✓⚠✗!]) (.+)$/u.exec(raw.trim())
    if (!m) continue
    const word = m[4].toLowerCase()
    const status =
      m[3] === '✓'
        ? 'connected'
        : /auth/.test(word)
          ? 'needs-auth'
          : /disabled/.test(word)
            ? 'disabled'
            : /pending|connecting/.test(word)
              ? 'pending'
              : 'failed'
    list.push({
      name: m[1].trim(),
      status,
      scope: '',
      target: m[2].replace(/ \((HTTP|SSE|stdio)\)$/i, '').trim(),
      tools: null,
      error: status === 'failed' ? m[4].trim() : '',
    })
  }
  return list
}
