export interface McpServer {
  name: string
  status: string
  scope: string
  target: string
  tools: number | null
  error: string
}

export function serverLabel(name: string): string {
  const plugin = name.startsWith('plugin:') ? name.slice(7).split(':')[0] : ''
  return plugin || name
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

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
