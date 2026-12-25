import type { ConnState } from '@aries/core/client'
import { t } from '@aries/core/i18n'

export const FAST_MS = 150
export const SLOW_MS = 500

export function latencyTone(ms: number): 'success' | 'warning' | 'destructive' {
  return ms < FAST_MS ? 'success' : ms <= SLOW_MS ? 'warning' : 'destructive'
}

export type LinkPhase = 'open' | 'settling' | 'connecting' | 'reconnecting' | 'offline' | 'failed'

export interface Link {
  phase: LinkPhase
  label: string
  detail?: string
  tone: 'success' | 'warning' | 'destructive' | 'off'
  breathing: boolean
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
