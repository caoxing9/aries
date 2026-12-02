// "On this network": the computers Bonjour finds here. One paired already
// is used; another asked to pair, its code shown to compare with the one
// the computer shows, the pairing link it answers with kept.

import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, Text, View } from 'react-native'
import { PairError, requestPair } from '@aries/bridge/host'
import { parsePairingLink } from '@aries/bridge/links'
import { b64, unb64 } from '@aries/bridge/bytes'
import { Icon } from '@/components/Icon'
import { deviceName, env } from '@/lib/connection'
import { addHost, switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { type Found, startScan, useNearby } from '@/lib/nearby'
import { notify } from '@/lib/notice'
import { WorkingMark } from '@/components/WorkingMark'

/** The paired host whose bridge key is `key`, if any. */
function pairedWith(key: string): string | undefined {
  return useHosts.getState().hosts.find((h) => {
    const lan = parsePairingLink(h.url)?.lan
    return lan && b64(lan.key) === key
  })?.id
}

async function pair(found: Found, setBusy: (key: string | null) => void): Promise<void> {
  const known = pairedWith(found.key)
  if (known) {
    switchHost(known)
    return
  }
  setBusy(found.key)
  const abort = new AbortController()
  try {
    const link = await requestPair(
      env,
      found.addr,
      unb64(found.key),
      deviceName(),
      (code) =>
        Alert.alert(
          tf('Pair with {}', found.name),
          tf(
            'Check that {} shows the code {}, and allow it there.',
            found.name,
            `${code.slice(0, 3)} ${code.slice(3)}`,
          ),
          [{ text: t('Cancel'), style: 'cancel', onPress: () => abort.abort() }],
        ),
      abort.signal,
    )
    addHost(link, undefined, found.name)
    notify('Paired')
  } catch (error) {
    const f = error instanceof PairError ? error.failure : { kind: 'failed' as const, error: (error as Error).message }
    if (!abort.signal.aborted)
      notify(
        f.kind === 'busy'
          ? 'The computer is answering another request'
          : f.kind === 'refused'
            ? 'The computer did not allow it'
            : f.error,
        'error',
      )
  } finally {
    setBusy(null)
  }
}

export function Nearby() {
  useZh()
  // The map, not a new array of it each time the store is read: that re-rendered without end (React's
  // "Maximum update depth exceeded") and took the welcome screen down with it.
  const byKey = useNearby((s) => s.found)
  const found = useMemo(() => Object.values(byKey), [byKey])
  const scanning = useNearby((s) => s.scanning)
  const [busy, setBusy] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  useEffect(() => startScan(), [round])
  return (
    <View className="gap-2">
      <View className="flex-row items-center px-2">
        <Text className="flex-1 text-xs font-medium text-muted-foreground uppercase">{t('On this network')}</Text>
        {scanning ? (
          <WorkingMark size={16} />
        ) : (
          <Pressable hitSlop={8} onPress={() => setRound((r) => r + 1)}>
            <Icon sf="arrow.clockwise" md="refresh" size={14} color="muted-foreground" />
          </Pressable>
        )}
      </View>
      <View className="overflow-hidden rounded-xl bg-card">
        {found.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-muted-foreground">
            {scanning ? t('Searching…') : t('No computer with Aries found here')}
          </Text>
        ) : (
          found.map((f, i) => (
            <Pressable
              key={f.key}
              disabled={busy !== null}
              onPress={() => void pair(f, setBusy)}
              className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${i ? 'border-t border-border' : ''}`}
            >
              <Icon sf="desktopcomputer" md="computer" size={18} color="muted-foreground" />
              <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
                {f.name}
              </Text>
              {busy === f.key ? (
                <ActivityIndicator size="small" />
              ) : (
                <Text className="text-sm text-primary">{pairedWith(f.key) ? t('Connect') : t('Pair')}</Text>
              )}
            </Pressable>
          ))
        )}
      </View>
    </View>
  )
}
