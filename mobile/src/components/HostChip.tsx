// The computer in use, how it is reached and whether it answers; pressed,
// the sheet that switches computers. On iOS 26 the bar's Liquid Glass is its
// background, as the buttons beside it have; elsewhere a fill of its own.

import { isLiquidGlassAvailable } from 'expo-glass-effect'
import { router } from 'expo-router'
import { Platform, Pressable, Text, View } from 'react-native'
import { useApp } from '@/lib/app'
import { currentHost, useHosts } from '@/lib/hosts'
import { useZh } from '@/lib/i18n'
import { Icon } from './Icon'

const GLASS = Platform.OS === 'ios' && isLiquidGlassAvailable()

export function HostChip() {
  useZh()
  const conn = useApp((s) => s.conn)
  useHosts((s) => s.current)
  const host = currentHost()
  const dot = conn.status === 'open' ? 'bg-success' : conn.status === 'connecting' ? 'bg-warning' : 'bg-destructive'
  const via = conn.status === 'open' ? conn.via : undefined
  return (
    <Pressable
      onPress={() => router.push('/hosts')}
      className={`max-w-[200px] flex-row items-center gap-1.5 rounded-full px-3 py-1.5 active:opacity-70 ${GLASS ? '' : 'bg-secondary'}`}
      accessibilityRole="button"
    >
      <View className={`size-2 rounded-full ${dot}`} />
      <Text className="shrink text-sm font-medium text-foreground" numberOfLines={1}>
        {host?.name ?? ''}
      </Text>
      {via === 'lan' && <Icon sf="wifi" md="wifi" size={12} color="muted-foreground" />}
      {via === 'relay' && <Icon sf="icloud" md="cloud" size={12} color="muted-foreground" />}
    </Pressable>
  )
}
