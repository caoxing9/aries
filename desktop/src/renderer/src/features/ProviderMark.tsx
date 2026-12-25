import { Cpu } from 'lucide-react'
import { cn } from '@/lib/utils'
import antigravitySvg from './composer/marks/antigravity.svg?raw'
import claudeSvg from './composer/marks/claude.svg?raw'
import codexSvg from './composer/marks/codex.svg?raw'
import deepseekSvg from './composer/marks/deepseek.svg?raw'
import geminiSvg from './composer/marks/gemini.svg?raw'
import grokSvg from './composer/marks/grok.svg?raw'

const bare = (svg: string) => svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<title>[\s\S]*?<\/title>/g, '')
const MARKS: Record<string, string> = {
  claude: bare(claudeSvg),
  codex: bare(codexSvg),
  antigravity: bare(antigravitySvg),
  gemini: bare(geminiSvg),
  grok: bare(grokSvg),
  dsh: bare(deepseekSvg),
}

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
