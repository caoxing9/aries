import type { UsageRefreshEvery } from '@/store/settings'
import type { ProviderUsage } from './pages/records'

const MINUTES: Record<UsageRefreshEvery, number> = { manual: 0, '5m': 5, '10m': 10, '30m': 30, hour: 60 }

export const refreshIntervalMs = (every: UsageRefreshEvery): number => MINUTES[every] * 60_000

export function resetPassedBetween(list: readonly ProviderUsage[], after: number, until: number): boolean {
  return list.some((p) =>
    p.windows.some((w) => {
      const at = Date.parse(w.resetsAt ?? '')
      return at > after && at <= until
    }),
  )
}

export function automaticReadDue({
  every,
  reading,
  triedAt,
  now,
}: {
  every: UsageRefreshEvery
  reading: { list: readonly ProviderUsage[]; at: number } | undefined
  triedAt: number
  now: number
}): boolean {
  const interval = refreshIntervalMs(every)
  if (!interval) return false
  const last = Math.max(reading?.at ?? 0, triedAt)
  return now - last >= interval || resetPassedBetween(reading?.list ?? [], last, now)
}
