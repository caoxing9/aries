// Shared usage report, plan limits, and forecasting via @aries/core/usage.
export {
  type AccountQuotaSummary,
  accountQuotaSummary,
  accountSummaryLeft,
  cacheHitRate,
  compact,
  compactWindowParts,
  creditsOf,
  currentWindow,
  dayLabel,
  dollars,
  familyDisplayName,
  forecast,
  groupUsageByFamily,
  hitRate,
  inferUsageFamily,
  type LimitHistory,
  limitWindow,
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
  sortUsageWindows,
  type Source,
  type Stats,
  type Tokens,
  tokensTotal,
  type Totals,
  type UsageColumn,
  type UsageFamilyGroup,
  usageOf,
  type UsageWindow,
  windowEffectiveUsed,
  windowLength,
  windowMatchesModel,
  windowRemainingPct,
} from '@aries/core/usage'

/** A moment in this phone's time: `14:05` today, `11-12 14:05` otherwise. */
export function timeLabel(at: number): string {
  const when = new Date(at * 1000)
  const now = new Date()
  const hm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  if (when.toDateString() === now.toDateString()) return hm
  return `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${hm}`
}
