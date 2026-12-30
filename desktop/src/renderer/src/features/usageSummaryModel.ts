import { type Agent, providerTrailOf, supervisedWorkersOf } from '@aries/core/model'
import { t } from '@/i18n'
import type { UsageDisplayMode } from '@/store/settings'
import {
  type AccountQuotaSummary,
  accountQuotaSummary,
  type ProviderUsage,
  type UsageFamilyGroup,
} from './pages/records'

export interface ActiveProviderInfo {
  model?: string
  running: boolean
  isMain: boolean
}

export interface ResolvedUsageFamily {
  group: UsageFamilyGroup
  focused: ProviderUsage
  summary: AccountQuotaSummary
  activeIds: string[]
}

export interface UsagePillEntry {
  acct: ProviderUsage
  family: string
  familyName: string
  summary: AccountQuotaSummary
}

export function activeProvidersFor(
  agent: Agent | undefined,
  supervisedWorkers: Agent[],
): Map<string, ActiveProviderInfo> {
  const map = new Map<string, ActiveProviderInfo>()
  if (!agent) return map
  const add = (provider: string | undefined, info: ActiveProviderInfo) => {
    if (!provider) return
    const prev = map.get(provider)
    if (!prev) map.set(provider, info)
    else if (info.running && !prev.running) map.set(provider, { ...prev, running: true })
  }
  const isBusy = (status: string) => status === 'running' || status === 'initializing'
  add(agent.provider, { model: agent.model, running: isBusy(agent.status), isMain: true })

  const workers = [...supervisedWorkers].sort((a, b) => {
    const rb = isBusy(b.status) ? 1 : 0
    const ra = isBusy(a.status) ? 1 : 0
    if (rb !== ra) return rb - ra
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  for (const w of workers) {
    add(w.provider, { model: w.model, running: isBusy(w.status), isMain: false })
  }

  for (const item of [...providerTrailOf(agent)].reverse()) {
    add(item.provider, { model: item.model, running: false, isMain: false })
  }
  return map
}

export function resolveUsageFamilies(
  groups: UsageFamilyGroup[],
  activeMap: Map<string, ActiveProviderInfo>,
  now: number,
): ResolvedUsageFamily[] {
  const activeOrder = [...activeMap.keys()]
  return groups.map((group) => {
    const activeIds = group.accounts
      .filter((a) => activeMap.has(a.id) && accountQuotaSummary(a, now, activeMap.get(a.id)?.model).effective !== null)
      .map((a) => a.id)
      .sort((a, b) => activeOrder.indexOf(a) - activeOrder.indexOf(b))
    const focused =
      (activeIds.length ? group.accounts.find((a) => a.id === activeIds[0]) : undefined) ??
      group.accounts.find((a) => accountQuotaSummary(a, now).effective !== null) ??
      group.accounts[0]
    const model = activeMap.get(focused.id)?.model
    const summary = accountQuotaSummary(focused, now, model)
    return { group, focused, summary, activeIds }
  })
}

export function accountsInOrder({ group, activeIds }: ResolvedUsageFamily): ProviderUsage[] {
  const rank = (id: string) => {
    const at = activeIds.indexOf(id)
    return at === -1 ? activeIds.length : at
  }
  return [...group.accounts].sort((a, b) => rank(a.id) - rank(b.id))
}

const unwrapped = (text: string) => {
  const inner = /^[(（](.*)[)）]$/.exec(text.trim())
  return (inner ? inner[1] : text).trim()
}

export function shortAccountName(acct: ProviderUsage, family: string, familyName: string): string {
  const trimmed = acct.name.trim()
  const rest = trimmed.slice(familyName.length)
  const named = trimmed.toLowerCase().startsWith(familyName.toLowerCase()) && /^[\s(（]/.test(rest)
  if (acct.id === family && (trimmed.toLowerCase() === familyName.toLowerCase() || (named && /^\s*[(（]/.test(rest)))) {
    return t('Default')
  }
  return (named && unwrapped(rest)) || trimmed
}

export function partitionUsageFamilies(
  resolved: ResolvedUsageFamily[],
  mode: UsageDisplayMode,
): { primaryFamilies: ResolvedUsageFamily[]; otherFamilies: ResolvedUsageFamily[] } {
  if (mode === 'all') return { primaryFamilies: resolved, otherFamilies: [] }
  const activeFamilies = resolved.filter((r) => r.activeIds.length > 0)
  if (!activeFamilies.length) return { primaryFamilies: resolved, otherFamilies: [] }
  return {
    primaryFamilies: activeFamilies,
    otherFamilies: resolved.filter((r) => r.activeIds.length === 0),
  }
}

export function selectUsagePillEntries(
  resolved: ResolvedUsageFamily[],
  activeMap: Map<string, ActiveProviderInfo>,
  hidden: string[],
  mode: UsageDisplayMode,
  now: number,
): UsagePillEntry[] {
  const activeOrder = [...activeMap.keys()]
  const hasActiveMatch = resolved.some((r) => r.activeIds.length > 0)
  if (mode === 'conversation' && hasActiveMatch) {
    return activeOrder.flatMap((providerId) => {
      const fam = resolved.find((r) => r.group.accounts.some((a) => a.id === providerId))
      if (!fam || hidden.includes(fam.group.family)) return []
      const acct = fam.group.accounts.find((a) => a.id === providerId)
      if (!acct) return []
      const summary = accountQuotaSummary(acct, now, activeMap.get(acct.id)?.model)
      if (summary.effective === null) return []
      return [{ acct, family: fam.group.family, familyName: fam.group.name, summary }]
    })
  }
  return resolved
    .filter((r) => !hidden.includes(r.group.family))
    .flatMap((r) => {
      if (r.summary.effective !== null) {
        return [{ acct: r.focused, family: r.group.family, familyName: r.group.name, summary: r.summary }]
      }
      const valid = r.group.accounts.find((a) => accountQuotaSummary(a, now).effective !== null)
      if (!valid) return []
      return [
        { acct: valid, family: r.group.family, familyName: r.group.name, summary: accountQuotaSummary(valid, now) },
      ]
    })
}

export { supervisedWorkersOf }
