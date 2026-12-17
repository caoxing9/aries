import { Cpu } from 'lucide-react'
import { type Provider, providerAliasBadge, providerFamily } from '@aries/core/model'
import antigravity from './marks/antigravity.svg?raw'
import claude from './marks/claude.svg?raw'
import codex from './marks/codex.svg?raw'
import deepseek from '../pages/icons/deepseek.svg?raw'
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
  dsh: clean(deepseek),
}

/** An agent's family from snapshot metadata (`extends`) else its id prefix (`claude-work` is Claude Code's). */
export function family(provider: string, providers?: readonly Provider[]): string {
  return providerFamily(provider, providers)
}

/** Raw cleaned SVG markup, family key, and optional multi-account alias badge for non-React widgets (e.g. CodeMirror chips). */
export function markSvg(
  provider: string,
  providers?: readonly Provider[],
): { family: string; svg?: string; badge?: string } {
  const f = family(provider, providers)
  return { family: f, svg: SVGS[f], badge: providerAliasBadge(provider, providers) }
}

/**
 * The agent's brand mark: Claude's, Codex's (OpenAI's), Antigravity's, Gemini's,
 * Grok's (xAI's) or DeepSeek's, else a glyph. Whenever multiple accounts/instances share the
 * same CLI family, automatically renders a unified bottom-right alias pill (`AN`,
 * `BO`, `WO`, …) everywhere in the app so accounts are always distinguishable.
 */
export function Mark({
  provider,
  size = 16,
  badge = true,
  className,
}: {
  provider: string
  size?: number
  /** Show the multi-account corner alias pill when sibling accounts exist in the same family (default true). */
  badge?: boolean
  className?: string
}) {
  const providers = useApp((s) => s.providers)
  const f = family(provider, providers)
  const svg = SVGS[f]
  const alias = badge ? providerAliasBadge(provider, providers) : undefined
  const xl = size >= 20
  const lg = size >= 17 && size < 20
  const sm = size <= 13

  const glyph = svg ? (
    <span
      className={cn(
        'inline-flex size-full items-center justify-center',
        (f === 'codex' || f === 'grok') && 'text-foreground',
        f === 'gemini' && 'text-primary',
      )}
      // Our own marks, from the repository.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  ) : (
    <Cpu className="size-full text-muted-foreground" />
  )

  return (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center',
        alias && (xl || lg ? 'mr-1' : sm ? 'mr-[3px]' : 'mr-[3.5px]'),
        className,
      )}
      style={{ width: size, height: size }}
    >
      {glyph}
      {alias && (
        <span
          data-testid="provider-alias-badge"
          className={cn(
            'pointer-events-none absolute flex items-center justify-center rounded-full border border-foreground/12 bg-popover leading-none font-semibold tracking-[-0.02em] text-foreground/80 shadow-[0_1px_2px_rgb(0_0_0/0.12)]',
            xl
              ? '-right-[5px] -bottom-[2px] h-[11px] min-w-[15px] px-[2.5px] text-[7px]'
              : lg
                ? '-right-[4.5px] -bottom-[2px] h-[10px] min-w-[13.5px] px-[2px] text-[6.5px]'
                : sm
                  ? '-right-[3.5px] -bottom-[1.5px] h-[8.5px] min-w-[11px] px-[1.5px] text-[5.5px]'
                  : '-right-[4px] -bottom-[1.5px] h-[9px] min-w-[12px] px-[1.5px] text-[6px]',
          )}
        >
          {alias}
        </span>
      )}
    </span>
  )
}
