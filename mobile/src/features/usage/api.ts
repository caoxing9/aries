import { parsePairingLink } from '@aries/bridge/links'
import { session } from '@/lib/app'
import { currentHost } from '@/lib/hosts'
import { creditsOf, type ProviderUsage, type Report, type ResetCredits, reportFromJson, usageOf } from './report'

export class UsageUnavailable extends Error {}

function isUnsupportedRpc(error: unknown): boolean {
  return error instanceof Error && /\b(unsupported|unknown)\b/i.test(error.message)
}

export async function hostUsage(): Promise<Report | null> {
  const s = session()
  if (!s) throw new UsageUnavailable('Session statistics come from Aries on the computer')
  try {
    const reply = await s.client.request('usage.local.request', {}, 60_000)
    return reportFromJson(reply.report)
  } catch (error) {
    if (!isUnsupportedRpc(error)) throw error
    const host = currentHost()
    if (!host || !parsePairingLink(host.url))
      throw new UsageUnavailable('Session statistics come from Aries on the computer')
    const reply = await s.client.ask({ type: 'aries_usage_request' }, 'aries_usage', () => true, 60_000)
    return reportFromJson(reply.report)
  }
}

function client() {
  const s = session()
  if (!s) throw new Error('Not connected to the service')
  return s.client
}

export async function planLimits(): Promise<ProviderUsage[]> {
  return usageOf(await client().request('provider.usage.list.request', {}, 90_000))
}

export async function resetCredits(): Promise<ResetCredits[]> {
  return creditsOf(await client().request('provider.credits.list.request', {}, 60_000))
}

export async function spendResetCredit(provider: string, requestId: string, creditId?: string): Promise<string> {
  const payload = await client().request(
    'provider.credits.use.request',
    { input: { provider, requestId, ...(creditId ? { creditId } : {}) } },
    120_000,
  )
  return typeof payload.outcome === 'string' ? payload.outcome : ''
}
