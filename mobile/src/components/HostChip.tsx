// The computer in use, how it is reached and whether it answers; pressed,
// the sheet that switches computers.

import { router } from 'expo-router'
import { Pressable, Text, View } from 'react-native'
import { useApp } from '@/lib/app'
import { currentHost, useHosts } from '@/lib/hosts'
import { useZh } from '@/lib/i18n'
import { Icon } from './Icon'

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
      className="max-w-[200px] flex-row items-center gap-1.5 rounded-full bg-secondary px-3 py-1.5 active:opacity-70"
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
