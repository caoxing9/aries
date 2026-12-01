// What the Usage tab asks the computer: its session-log statistics (the
// computer's Sophon reads them; the phone has no logs), the plan limits
// the service reports, a provider's reset credits, and spending one.

import { parsePairingLink } from '@sophon/bridge/links'
import { session } from '@/lib/app'
import { currentHost } from '@/lib/hosts'
import { creditsOf, type ProviderUsage, type Report, type ResetCredits, reportFromJson, usageOf } from './report'

// ---------------------------------------------------------------------------
// The computer's session logs
//
// The computer's Sophon (its bridge: `desktop/src/main/bridge/bridge.ts`
// `ownAnswer`, the NSH app's `src/daemon/bridge.rs`) answers a frame of its
// own, not a session message:
//
//   phone → bridge   {"type":"sophon_usage_request"}
//   bridge → phone   {"type":"sophon_usage","report":{…}}   (`report` left out when it could not read the logs)
//
// A service reached by its address alone (no pairing link, so no bridge)
// has no one to answer it: `UsageUnavailable` at once.

/** No one to ask: the computer is reached without its Sophon (a service by its address). */
export class UsageUnavailable extends Error {}

/** The computer's session-log report; `null` when it has none to give. */
export async function hostUsage(): Promise<Report | null> {
  const s = session()
  const host = currentHost()
  if (!s || !host || !parsePairingLink(host.url)) throw new UsageUnavailable('Session statistics come from Sophon on the computer')
  const reply = await s.client.ask({ type: 'sophon_usage_request' }, 'sophon_usage', () => true, 60_000)
  return reportFromJson(reply.report)
}

// ---------------------------------------------------------------------------
// The service's plan limits and reset credits

function client() {
  const s = session()
  if (!s) throw new Error('Not connected to the service')
  return s.client
}

/** Each provider's plan limits (each provider asked on its own, some over the network: a long wait). */
export async function planLimits(): Promise<ProviderUsage[]> {
  return usageOf(await client().request('provider.usage.list.request', {}, 90_000))
}

/** The reset credits each provider offers; none when the service has no plugin to say. */
export async function resetCredits(): Promise<ResetCredits[]> {
  return creditsOf(await client().request('provider.credits.list.request', {}, 60_000))
}

/**
 * Spends one of `provider`'s reset credits. `requestId` names the attempt:
 * a retry after no answer sends the same one, so it is not a second credit.
 * Resolves the outcome: `reset`, `nothing_to_reset`, `already_redeemed`, `no_credit`…
 */
export async function spendResetCredit(provider: string, requestId: string, creditId?: string): Promise<string> {
  const payload = await client().request('provider.credits.use.request', { input: { provider, requestId, ...(creditId ? { creditId } : {}) } }, 120_000)
  return typeof payload.outcome === 'string' ? payload.outcome : ''
}
