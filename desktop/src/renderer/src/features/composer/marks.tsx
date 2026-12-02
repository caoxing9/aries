import { Cpu } from 'lucide-react'
import { type Provider, providerFamily } from '@aries/core/model'
import antigravity from './marks/antigravity.svg?raw'
import claude from './marks/claude.svg?raw'
import codex from './marks/codex.svg?raw'
import gemini from './marks/gemini.svg?raw'
import grok from './marks/grok.svg?raw'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'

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
  grok: clean(grok),
}

/** An agent's family from snapshot metadata (`extends`) else its id prefix (`claude-work` is Claude Code's). */
export function family(provider: string, providers?: readonly Provider[]): string {
  return providerFamily(provider, providers)
}

/** The agent's mark: Claude's, Codex's (OpenAI's), Antigravity's, Gemini's or Grok's (xAI's), else a glyph. */
export function Mark({ provider, size = 16, className }: { provider: string; size?: number; className?: string }) {
  const providers = useApp((s) => s.providers)
  const f = family(provider, providers)
  const svg = SVGS[f]
  if (!svg)
    return <Cpu className={cn('shrink-0 text-muted-foreground', className)} style={{ width: size, height: size }} />
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 items-center justify-center',
        (f === 'codex' || f === 'grok') && 'text-foreground',
        f === 'gemini' && 'text-primary',
        className,
      )}
      style={{ width: size, height: size }}
      // Our own marks, from the repository.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
