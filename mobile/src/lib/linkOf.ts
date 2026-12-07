// What the connection reads as on screen, from its state alone (`link.ts`
// keeps the state; this is kept apart for its tests).
//
// The dot: while connected its colour is the round trip (green under 150 ms,
// amber to 500, red past it); while connecting it breathes, amber; a grey
// ring when the phone or the computer cannot be reached. Games use tighter
// bounds; here it is typing and reading, and the relay in China (~95 ms)
// reads green.

import type { ConnState } from '@aries/core/client'
import { t } from '@aries/core/i18n'

/** Under it the round trip reads green; up to `SLOW_MS` amber; past it red. */
export const FAST_MS = 150
export const SLOW_MS = 500

export function latencyTone(ms: number): 'success' | 'warning' | 'destructive' {
  return ms < FAST_MS ? 'success' : ms <= SLOW_MS ? 'warning' : 'destructive'
}

/** `settling`: just lost, not shown yet (it looks connected). */
export type LinkPhase = 'open' | 'settling' | 'connecting' | 'reconnecting' | 'offline' | 'failed'

export interface Link {
  phase: LinkPhase
  /** A line to show for it: "Connected · through the relay", "Reconnecting…". */
  label: string
  /** Why it is not connected, when known. */
  detail?: string
  /** The dot's colour: the round trip while connected, amber while connecting, `off` (a grey ring) when unreachable. */
  tone: 'success' | 'warning' | 'destructive' | 'off'
  /** Whether the dot breathes: connecting. */
  breathing: boolean
  /** The round trip (ms), while connected and known. */
  latencyMs?: number
  conn: ConnState
}

export function linkOf(
  conn: ConnState,
  online: boolean,
  shown: boolean,
  latencyMs: number | null = null,
): Omit<Link, 'conn'> {
  if (conn.status === 'open')
    return {
      phase: 'open',
      tone: latencyMs === null ? 'success' : latencyTone(latencyMs),
      breathing: false,
      ...(latencyMs === null ? {} : { latencyMs }),
      label:
        conn.via === 'lan'
          ? t('Connected · over the local network')
          : conn.via === 'p2p'
            ? t('Connected · peer to peer')
            : conn.via === 'relay'
              ? t('Connected · through the relay')
              : t('Connected'),
    }
  if (!shown) return { phase: 'settling', tone: 'success', breathing: false, label: t('Reconnecting…') }
  if (!online) return { phase: 'offline', tone: 'off', breathing: false, label: t('This phone is offline') }
  if (conn.status === 'closed')
    return { phase: 'failed', tone: 'off', breathing: false, label: t("Can't reach your computer"), detail: conn.error }
  if (conn.attempt === 0 && !conn.error)
    return { phase: 'connecting', tone: 'warning', breathing: true, label: t('Connecting…') }
  return { phase: 'reconnecting', tone: 'warning', breathing: true, label: t('Reconnecting…'), detail: conn.error }
}
