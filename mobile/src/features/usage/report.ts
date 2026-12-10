// Shared usage report, plan limits, and forecasting via @aries/core/usage.
export {
  cacheHitRate,
  compact,
  creditsOf,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  hitRate,
  type LimitHistory,
  type ModelRow,
  nowSecs,
  type Point,
  type ProviderUsage,
  type Range,
  recordLimit,
  type Report,
  reportFromJson,
  type ResetCredits,
  type ResetOption,
  rfc3339,
  type Source,
  type Stats,
  type Tokens,
  tokensTotal,
  type Totals,
  usageOf,
  type UsageWindow,
  windowLength,
} from '@aries/core/usage'

/** A moment in this phone's time: `14:05` today, `11-12 14:05` otherwise. */
export function timeLabel(at: number): string {
  const when = new Date(at * 1000)
  const now = new Date()
  const hm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  if (when.toDateString() === now.toDateString()) return hm
  return `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${hm}`
}
