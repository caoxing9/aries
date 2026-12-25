export {
  compact,
  compactWindowParts,
  creditsOf,
  currentWindow,
  dayLabel,
  dollars,
  forecast,
  groupUsageByFamily,
  hitRate,
  type LimitHistory,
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
  type Stats,
  tokensTotal,
  type Totals,
  type UsageFamilyGroup,
  usageOf,
  type UsageWindow,
  windowEffectiveUsed,
  windowLength,
  windowRemainingPct,
} from '@aries/core/usage'

export function timeLabel(at: number): string {
  const when = new Date(at * 1000)
  const now = new Date()
  const hm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  if (when.toDateString() === now.toDateString()) return hm
  return `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${hm}`
}
