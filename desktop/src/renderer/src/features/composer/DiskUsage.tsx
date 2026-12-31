import { HardDrive } from 'lucide-react'
import { useEffect, useState } from 'react'
import { diskUsage } from '@aries/core/disk'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { t, tf, useZh } from '@/i18n'
import { client, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { onAnotherComputer, useHosts } from '../hosts/store'

export function DiskUsage() {
  const enabled = useSettings((s) => s.showDiskUsage)
  const connected = useApp((s) => s.conn.status === 'open')
  const home = useHosts((s) => (s.state && !onAnotherComputer(s.state) ? (s.state.current ?? 'local') : null))
  return enabled && connected && home ? <LocalDisk key={home} /> : null
}

function LocalDisk() {
  useZh()
  const [usage, setUsage] = useState<ReturnType<typeof diskUsage>>(null)
  useEffect(() => {
    let active = true
    async function refresh() {
      const data = await client.request('usage.disk.request', {}, 5000).then(diskUsage, () => null)
      if (active) setUsage(data)
    }
    void refresh()
    const timer = setInterval(refresh, 60_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  if (!usage) return null
  const label = tf('Disk usage: {} of {} used, {} free', usage.used, usage.total, usage.free)
  const fill = { width: `${usage.percent}%` }
  return (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>
        <span
          aria-label={`${label} · ${tf('{}% used', usage.percent)}`}
          role="img"
          tabIndex={0}
          className="disk-usage order-first mr-auto flex h-5 shrink-0 cursor-default items-center gap-1.5 rounded px-1.5 text-muted-foreground/80 transition-colors duration-150 hover:bg-foreground/5 hover:text-foreground focus-visible:text-foreground"
        >
          <HardDrive className="size-(--icon-sm)" strokeWidth={1.75} />
          <span className="h-[3px] w-7 overflow-hidden rounded-full bg-foreground/10 @max-[540px]/controls:w-5">
            <span className="block h-full rounded-full bg-current/75" style={fill} />
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent
        align="start"
        side="top"
        sideOffset={6}
        className="w-[212px] rounded-lg border bg-card px-3 py-2.5 text-foreground tabular-nums shadow-md [&>span]:hidden"
      >
        <div className="flex justify-between font-medium">
          {t('Local disk')}
          <span className="text-muted-foreground">{tf('{}% used', usage.percent)}</span>
        </div>
        <div className="my-2 h-1 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-muted-foreground" style={fill} />
        </div>
        <dl className="grid grid-cols-[1fr_auto] gap-y-1 text-right [&>dt]:text-left [&>dt]:text-muted-foreground">
          <dt>{t('Used space')}</dt>
          <dd>{usage.used}</dd>
          <dt>{t('Free space')}</dt>
          <dd>{usage.free}</dd>
          <dt>{t('Total capacity')}</dt>
          <dd>{usage.total}</dd>
        </dl>
      </TooltipContent>
    </Tooltip>
  )
}
