// Claude Code's MCP servers as `/mcp` shows them: what it answers to
// `mcp_status`, the request the Agent SDK's `mcpServerStatus` makes.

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

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The servers of an answer to `mcp_status`; null when it is not one. */
export function mcpServers(answer: unknown): McpServer[] | null {
  const list = (answer as { mcpServers?: unknown } | null | undefined)?.mcpServers
  if (!Array.isArray(list)) return null
  return (list as Record<string, unknown>[])
    .filter((s) => !!text(s?.name))
    .map((s) => {
      const config = (s.config ?? {}) as { url?: unknown; command?: unknown; args?: unknown }
      const args = Array.isArray(config.args) ? config.args : []
      return {
        name: text(s.name),
        status: text(s.status),
        scope: text(s.scope),
        target: text(config.url) || [config.command, ...args].map(text).filter(Boolean).join(' '),
        tools: Array.isArray(s.tools) ? s.tools.length : null,
        error: text(s.error),
      }
    })
}
