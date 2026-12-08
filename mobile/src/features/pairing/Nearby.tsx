// "On this network": the computers Bonjour finds here. One paired already
// is used; another asked to pair, its code shown to compare with the one
// the computer shows, the pairing link it answers with kept. The code is
// our own dialog, not the system's alert: that one cannot be closed from
// code, so it stayed up after the computer allowed the pairing.

import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Modal, Pressable, Text, View } from 'react-native'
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

/** A pairing waiting on the computer: the code to compare, and how to give up on it. */
type Asking = { name: string; code: string; cancel: () => void }

async function pair(
  found: Found,
  setBusy: (key: string | null) => void,
  setAsking: (asking: Asking | null) => void,
): Promise<void> {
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
        setAsking({ name: found.name, code: `${code.slice(0, 3)} ${code.slice(3)}`, cancel: () => abort.abort() }),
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
    setAsking(null)
    setBusy(null)
  }
}

/** The code to compare with the one the computer shows, up until it answers. */
function CodeDialog({ asking }: { asking: Asking | null }) {
  return (
    <Modal visible={!!asking} transparent animationType="fade" statusBarTranslucent onRequestClose={asking?.cancel}>
      <View className="flex-1 items-center justify-center bg-black/40 px-8">
        <View className="w-full max-w-[360px] rounded-[28px] bg-card px-6 pt-6 pb-4" style={{ elevation: 6 }}>
          <Text className="text-lg font-semibold text-foreground">{asking && tf('Pair with {}', asking.name)}</Text>
          <Text className="mt-2 text-sm text-muted-foreground">
            {asking && tf('Check that {} shows the code {}, and allow it there.', asking.name, asking.code)}
          </Text>
          <Text className="mt-4 text-center text-3xl font-semibold tracking-widest text-foreground" selectable>
            {asking?.code}
          </Text>
          <Pressable
            onPress={asking?.cancel}
            className="mt-5 h-11 items-center justify-center rounded-full bg-accent active:opacity-70"
          >
            <Text className="text-base font-medium text-foreground">{t('Cancel')}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

export function Nearby() {
  useZh()
  // The map, not a new array of it each time the store is read: that re-rendered without end (React's
  // "Maximum update depth exceeded") and took the welcome screen down with it.
  const byKey = useNearby((s) => s.found)
  const found = useMemo(() => Object.values(byKey), [byKey])
  const scanning = useNearby((s) => s.scanning)
  const [busy, setBusy] = useState<string | null>(null)
  const [asking, setAsking] = useState<Asking | null>(null)
  const [round, setRound] = useState(0)
  useEffect(() => startScan(), [round])
  return (
    <View className="gap-2">
      <CodeDialog asking={asking} />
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
              onPress={() => void pair(f, setBusy, setAsking)}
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
