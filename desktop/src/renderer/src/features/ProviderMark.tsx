// An agent's mark, by its provider family: the model picker's, the settings'
// rows', the island's rows'.

import { Cpu } from 'lucide-react'
import { cn } from '@/lib/utils'
import grokSvg from './composer/marks/grok.svg?raw'
import antigravitySvg from './pages/icons/antigravity.svg?raw'
import claudeSvg from './pages/icons/claude.svg?raw'
import codexSvg from './pages/icons/codex.svg?raw'
import deepseekSvg from './pages/icons/deepseek.svg?raw'
import geminiSvg from './pages/icons/gemini.svg?raw'

// Without their `<title>`s and comments: the row's own words name it.
const bare = (svg: string) => svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<title>[\s\S]*?<\/title>/g, '')
const MARKS: Record<string, string> = {
  claude: bare(claudeSvg),
  codex: bare(codexSvg),
  antigravity: bare(antigravitySvg),
  gemini: bare(geminiSvg),
  grok: bare(grokSvg),
  dsh: bare(deepseekSvg),
}

/**
 * Claude's, Codex's, Antigravity's, Gemini's, Grok's, DeepSeek's mark; a chip for others.
 * `ground="dark"` for a black ground whatever the theme (the island).
 */
export function ProviderMark({ family, size = 16, ground }: { family: string; size?: number; ground?: 'dark' }) {
  const svg = MARKS[family]
  if (!svg)
    return (
      <Cpu
        className={cn('shrink-0', ground === 'dark' ? 'text-white/60' : 'text-muted-foreground')}
        style={{ width: size, height: size }}
      />
    )
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 [&>svg]:size-full',
        (family === 'codex' || family === 'grok') && (ground === 'dark' ? 'text-white' : 'text-foreground'),
        family === 'gemini' && 'text-primary',
        family === 'claude' && 'text-[#d97757]',
      )}
      style={{ width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
