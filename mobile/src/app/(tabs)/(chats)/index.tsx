import { router, Stack } from 'expo-router'
import { Platform, Pressable, Text, View } from 'react-native'
import { HostChip } from '@/components/HostChip'
import { hostFirst } from '@/components/TabStack'
import { Icon } from '@/components/Icon'
import { ChatList, compose } from '@/features/chats/ChatList'
import { EmptyDetail } from '@/features/layout/EmptyDetail'
import { cachedAttentionCount } from '@/features/orchestration/store'
import { useApp } from '@/lib/app'
import { usePullToSearch } from '@/lib/pullToSearch'
import { t, useZh } from '@/lib/i18n'
import { useLayout } from '@/lib/useLayout'

const openDecisions = () => router.push('/decisions')
const openSearch = () => router.push({ pathname: '/search', params: { scope: 'chats' } })

export default function Chats() {
  useZh()
  const pull = usePullToSearch('chats')
  const { mode } = useLayout()
  const attentionCount = useApp((s) => cachedAttentionCount(s.agents))
  if (mode !== 'phone') return <EmptyDetail />

  return (
    <>
      <Stack.Screen
        options={{
          title: t('Chats'),
          unstable_headerRightItems: () =>
            hostFirst(
              [
                {
                  type: 'button',
                  label: t('Needs you'),
                  icon: { type: 'sfSymbol', name: attentionCount > 0 ? 'bell.badge' : 'bell' },
                  onPress: openDecisions,
                },
                {
                  type: 'button',
                  label: t('New conversation'),
                  icon: { type: 'sfSymbol', name: 'square.and.pencil' },
                  onPress: compose,
                },
              ],
              true,
            ),
          headerRight: Platform.OS === 'ios' ? undefined : () => <AndroidActions badge={attentionCount} />,
        }}
      />
      <ChatList query="" contentInsetAdjustmentBehavior="automatic" {...pull} />
    </>
  )
}

function AndroidActions({ badge }: { badge: number }) {
  return (
    <View className="flex-row items-center gap-2">
      <View className="max-w-[128px]">
        <HostChip chats />
      </View>
      <Pressable
        onPress={openSearch}
        accessibilityRole="button"
        accessibilityLabel={t('Search')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="magnifyingglass" md="search" size={18} />
      </Pressable>
      <Pressable
        onPress={openDecisions}
        accessibilityRole="button"
        accessibilityLabel={badge > 0 ? `${t('Needs you')} (${badge})` : t('Needs you')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="bell" md="notifications-none" size={17} />
        {badge > 0 && (
          <View className="absolute -top-0.5 -right-0.5 min-w-4 items-center justify-center rounded-full bg-destructive px-1">
            <Text className="text-[10px] font-bold text-primary-foreground" style={{ fontVariant: ['tabular-nums'] }}>
              {badge > 99 ? '99+' : badge}
            </Text>
          </View>
        )}
      </Pressable>
      <Pressable
        onPress={compose}
        accessibilityRole="button"
        accessibilityLabel={t('New conversation')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="square.and.pencil" md="edit" size={17} />
      </Pressable>
    </View>
  )
}
