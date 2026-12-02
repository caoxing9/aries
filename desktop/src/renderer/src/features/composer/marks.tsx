import { Cpu } from 'lucide-react'
import antigravity from './marks/antigravity.svg?raw'
import claude from './marks/claude.svg?raw'
import codex from './marks/codex.svg?raw'
import gemini from './marks/gemini.svg?raw'
import { cn } from '@/lib/utils'

const clean = (svg: string) =>
  svg
    .replace(/<!--[\s\S]*?-->/g, '')
    // The root's own size only: a clip path's rect keeps its own.
    .replace(/<svg[^>]*>/, (open) =>
      open.replace(/\s(width|height|style)="[^"]*"/g, '').replace('<svg', '<svg width="100%" height="100%"'),
    )
const SVGS: Record<string, string> = {
  claude: clean(claude),
  codex: clean(codex),
  antigravity: clean(antigravity),
  gemini: clean(gemini),
}

/** An agent's family from its id (`claude-work` is Claude Code's). */
export function family(provider: string): string {
  for (const f of ['claude', 'codex', 'antigravity', 'gemini'])
    if (provider === f || provider.startsWith(`${f}-`) || provider.startsWith(`${f}_`)) return f
  return provider
}

/** The agent's mark: Claude's, Codex's (OpenAI's), Antigravity's or Gemini's, else a glyph. */
export function Mark({ provider, size = 16, className }: { provider: string; size?: number; className?: string }) {
  const f = family(provider)
  const svg = SVGS[f]
  if (!svg)
    return <Cpu className={cn('shrink-0 text-muted-foreground', className)} style={{ width: size, height: size }} />
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 items-center justify-center',
        f === 'codex' && 'text-foreground',
        f === 'gemini' && 'text-primary',
        className,
      )}
      style={{ width: size, height: size }}
      // Our own marks, from the repository.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
