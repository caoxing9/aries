// What is left of each agent's plan this week, at the top right (as T3
// Code's): "This week left", then each agent
// with a reading, its ring and what is left of its weekly limit (else of its
// 5-hour one). Green while there is plenty, amber under 25%, red under 10%.
// The chevron opens each one's windows and when they start again; a press
// on the readings opens the usage page.

import { Activity, ChevronDown, RotateCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { showPage } from '@/store/app'
import { limitWindow, Ring, useLimits } from './composer/bars'

const WEEK = 7 * 86_400
const FIVE_HOURS = 5 * 3600

const tone = (left: number) => (left < 10 ? 'text-destructive' : left < 25 ? 'text-warning' : 'text-success')
const fill = (left: number) => (left < 10 ? 'bg-destructive' : left < 25 ? 'bg-warning' : 'bg-success')

/** `3d 4h`, `2h 5m`, `7m`. */
function timeLeft(secs: number): string {
  const d = Math.floor(secs / 86_400)
  const h = Math.floor((secs % 86_400) / 3600)
  const m = Math.floor((secs % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${Math.max(1, m)}m`
}

function useReadings() {
  const [, tick] = useState(0)
  useEffect(() => {
    const off = useLimits.subscribe(() => tick((n) => n + 1))
    // Each minute, for the time left.
    const timer = setInterval(() => tick((n) => n + 1), 60_000)
    return () => {
      off()
      clearInterval(timer)
    }
  }, [])
  const now = Date.now()
  return useLimits.get().flatMap((p) => {
    const week = limitWindow(p, WEEK)
    const hours = limitWindow(p, FIVE_HOURS)
    const used = (week ?? hours)?.pct
    if (used === undefined) return []
    const name = p.id === 'codex' ? 'Codex' : p.id === 'claude' ? 'Claude' : p.name || p.id
    const windows = (
      [
        ['5h', hours],
        ['Week', week],
      ] as const
    )
      .filter(([, w]) => w)
      .map(([word, w]) => ({
        word,
        left: Math.min(100, Math.max(0, 100 - w!.pct)),
        resetsIn: w!.resets && w!.resets > now ? Math.round((w!.resets - now) / 1000) : undefined,
      }))
    return [{ id: p.id, name, left: Math.min(100, Math.max(0, 100 - used)), windows }]
  })
}

export function UsageSummary() {
  useZh()
  const list = useReadings()
  if (!list.length) return null
  return (
    <div
      className="no-drag flex h-7 min-w-0 shrink items-center overflow-hidden rounded-full border bg-card"
      data-testid="usage-summary"
    >
      <button
        type="button"
        aria-label={t('Usage')}
        onClick={() => showPage('usage')}
        className="flex h-full min-w-0 items-center gap-2.5 overflow-hidden rounded-full pr-1 pl-3 hover:bg-accent/60"
      >
        <span className="shrink-0 text-[11px] text-(--fg-faint)">{t('This week left')}</span>
        {list.map((u) => (
          <span key={u.id} className="flex shrink-0 items-center gap-[5px]">
            <Ring pct={u.left} className={tone(u.left)} />
            <span className="max-w-28 truncate text-[12.5px] font-medium">{u.name}</span>
            <span className={cn('font-mono text-[12.5px]', tone(u.left))}>{Math.round(u.left)}%</span>
          </span>
        ))}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('Usage details')}
            className="mr-px flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent data-[state=open]:bg-accent"
          >
            <ChevronDown className="size-[13px]" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[300px] p-2" data-testid="usage-details">
          {list.map((u) => (
            <div key={u.id} className="flex flex-col gap-1.5 px-2 py-2">
              <span className="text-[13px] font-semibold">{u.name}</span>
              {u.windows.map((w) => (
                <div key={w.word} className="flex items-center gap-2">
                  <span className="w-[42px] text-[11.5px] text-muted-foreground">{t(w.word)}</span>
                  <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-muted">
                    <span className={cn('block h-full rounded-full', fill(w.left))} style={{ width: `${w.left}%` }} />
                  </span>
                  <span className={cn('w-9 text-right font-mono text-[11.5px]', tone(w.left))}>
                    {Math.round(w.left)}%
                  </span>
                  <span className="w-[54px] text-right font-mono text-[11.5px] text-(--fg-faint)">
                    {w.resetsIn ? timeLeft(w.resetsIn) : ''}
                  </span>
                </div>
              ))}
            </div>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => showPage('usage')}>
            <Activity />
            {t('Open usage')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => useLimits.refresh()}>
            <RotateCw />
            {t('Refresh')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
