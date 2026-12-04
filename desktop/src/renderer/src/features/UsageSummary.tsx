// What is left of each agent's plan this week, at the top right (as T3
// Code's): "This week left", then each agent
// with a reading, its ring and what is left of its weekly limit (else of its
// 5-hour one). Green while there is plenty, amber under 25%, red under 10%.
// The pointer resting on it opens each one's windows and when they start
// again (and stays open while the pointer is in it); a press on the
// readings opens the usage page. The eye beside each name in the card takes
// it out of the pill (and folds it to its name in the card) or brings it back.

import { Activity, Eye, EyeOff, RotateCw } from 'lucide-react'
import { HoverCard } from 'radix-ui'
import { type ReactNode, useEffect, useState } from 'react'
import { t, useZh } from '@/i18n'
import { cn } from '@/lib/utils'
import { showPage } from '@/store/app'
import { updateSettings, useSettings } from '@/store/settings'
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

/** Takes a plan out of the pill, or brings it back. */
function toggleShown(id: string) {
  const hidden = useSettings.getState().hiddenUsage
  updateSettings({ hiddenUsage: hidden.includes(id) ? hidden.filter((x) => x !== id) : [...hidden, id] })
}

export function UsageSummary() {
  useZh()
  const list = useReadings()
  const hidden = useSettings((s) => s.hiddenUsage)
  if (!list.length) return null
  const shown = list.filter((u) => !hidden.includes(u.id))
  return (
    <HoverCard.Root openDelay={120} closeDelay={180}>
      <HoverCard.Trigger asChild>
        <div
          className="no-drag flex h-7 min-w-0 shrink items-center overflow-hidden rounded-full border bg-card"
          data-testid="usage-summary"
        >
          <button
            type="button"
            aria-label={t('Usage')}
            onClick={() => showPage('usage')}
            className="flex h-full min-w-0 items-center gap-2.5 overflow-hidden rounded-full pr-3 pl-3 hover:bg-accent/60"
          >
            {shown.length ? (
              <span className="shrink-0 text-[11px] text-(--fg-faint)">{t('This week left')}</span>
            ) : (
              // Every plan taken out: the pill stays, as a way back to them.
              <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-muted-foreground [&_svg]:size-3.5">
                <Activity />
                {t('Usage')}
              </span>
            )}
            {shown.map((u) => (
              <span key={u.id} className="flex shrink-0 items-center gap-[5px]">
                <Ring pct={u.left} className={tone(u.left)} />
                <span className="max-w-28 truncate text-[12.5px] font-medium">{u.name}</span>
                <span className={cn('font-mono text-[12.5px]', tone(u.left))}>{Math.round(u.left)}%</span>
              </span>
            ))}
          </button>
        </div>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          align="end"
          sideOffset={6}
          className="z-50 flex w-[300px] flex-col rounded-xl border bg-popover p-2 text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
          data-testid="usage-details"
        >
          {list.map((u) => {
            const off = hidden.includes(u.id)
            return (
              <div key={u.id} className={cn('flex flex-col gap-1.5 px-2', off ? 'py-1' : 'py-2')}>
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-[13px] font-semibold',
                      off && 'font-normal text-(--fg-faint)',
                    )}
                  >
                    {u.name}
                  </span>
                  <button
                    type="button"
                    aria-label={off ? t('Show in top bar') : t('Hide from top bar')}
                    title={off ? t('Show in top bar') : t('Hide from top bar')}
                    aria-pressed={!off}
                    onClick={() => toggleShown(u.id)}
                    data-testid="usage-toggle"
                    className="flex size-6 shrink-0 cursor-default items-center justify-center rounded-md text-(--fg-faint) outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-3.5"
                  >
                    {off ? <EyeOff /> : <Eye />}
                  </button>
                </div>
                {!off &&
                  u.windows.map((w) => (
                    <div key={w.word} className="flex items-center gap-2">
                      <span className="w-[42px] text-[11.5px] text-muted-foreground">{t(w.word)}</span>
                      <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-muted">
                        <span
                          className={cn('block h-full rounded-full', fill(w.left))}
                          style={{ width: `${w.left}%` }}
                        />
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
            )
          })}
          <div className="mx-1 my-1.5 h-px bg-border" />
          <Action icon={<Activity />} label={t('Open usage')} onClick={() => showPage('usage')} />
          <Action icon={<RotateCw />} label={t('Refresh')} onClick={() => useLimits.refresh()} />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  )
}

/** A row at the card's foot, as a menu's item. */
function Action({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] outline-hidden hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground"
    >
      {icon}
      {label}
    </button>
  )
}
