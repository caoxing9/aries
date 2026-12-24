// The sidebar on a wide window: the conversations, the one open beside it
// picked; over them its title, the way to put it away and a new
// conversation, a search field always there (no pull to open it, as on a
// phone); under them the computer in use and the other tabs, which a
// conversation open beside the sidebar covers.

import { router, usePathname } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { Platform, Pressable, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { SFSymbol } from 'expo-symbols'
import { HostChip } from '@/components/HostChip'
import { Icon, type IconProps } from '@/components/Icon'
import { ChatList, compose } from '@/features/chats/ChatList'
import { cachedAttentionCount } from '@/features/orchestration/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { toggleSidebar, useLayout, useSidebar } from '@/lib/useLayout'
import { openBeside, openTab, type Tab } from './navigate'

export function Sidebar() {
  useZh()
  const insets = useSafeAreaInsets()
  const c = useColors()
  const { mode, atFold } = useLayout()
  const pathname = usePathname()
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  const handleOpen = useCallback((id: string) => openBeside(id, pathnameRef.current), [])
  const attentionCount = useApp((s) => cachedAttentionCount(s.agents))
  const [query, setQuery] = useState('')
  const selected = pathname.startsWith('/chat/') ? decodeURIComponent(pathname.slice('/chat/'.length)) : undefined
  const openDecisions = () => {
    useSidebar.setState({ open: false })
    router.push('/decisions')
  }
  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-1 pl-5 pr-2 pt-2 pb-1">
        <Text className="flex-1 text-[22px] font-bold text-foreground" accessibilityRole="header" numberOfLines={1}>
          {t('Chats')}
        </Text>
        <BarButton
          sf={attentionCount > 0 ? 'bell.badge' : 'bell'}
          md="notifications-none"
          label={t('Needs you')}
          badge={attentionCount}
          onPress={openDecisions}
        />
        {!atFold && (
          <BarButton
            sf="sidebar.left"
            md="view-sidebar"
            label={mode === 'overlay' ? t('Close') : t('Hide sidebar')}
            onPress={() => toggleSidebar(mode)}
          />
        )}
        <BarButton sf="square.and.pencil" md="edit" label={t('New conversation')} onPress={compose} />
      </View>
      <View className="mx-4 mt-1 mb-2 h-9 flex-row items-center gap-1.5 rounded-[10px] bg-secondary px-2.5">
        <Icon sf="magnifyingglass" md="search" size={15} color="muted-foreground" />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={t('Search')}
          placeholderTextColor={c['muted-foreground']}
          clearButtonMode="while-editing"
          returnKeyType="search"
          autoCorrect={false}
          // Android pads a field top and bottom of its own, which cut the words off in the 36pt here.
          className={`flex-1 text-[16px] text-foreground ${Platform.OS === 'android' ? 'py-0' : ''}`}
          accessibilityLabel={t('Search')}
        />
        {/* Android has no clear button of the field's own (clearButtonMode is iOS's): one drawn here. */}
        {Platform.OS === 'android' && !!query && (
          <Pressable
            onPress={() => setQuery('')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('Clear')}
            className="active:opacity-60"
          >
            <Icon sf="xmark.circle.fill" md="cancel" size={15} color="muted-foreground" />
          </Pressable>
        )}
      </View>
      <ChatList query={query} selected={selected} onOpen={handleOpen} keyboardShouldPersistTaps="handled" />
      <View
        className="flex-row items-center gap-1 border-t border-border px-3 pt-2"
        style={{ paddingBottom: Math.max(insets.bottom, 8) }}
      >
        <View className="shrink grow items-start">
          <HostChip chats />
        </View>
        <TabButton href="/(tabs)/projects" sf="folder" md="folder" label={t('Projects')} pathname={pathname} />
        <TabButton href="/(tabs)/usage" sf="chart.bar" md="bar-chart" label={t('Usage')} pathname={pathname} />
        <TabButton href="/(tabs)/settings" sf="gearshape" md="settings" label={t('Settings')} pathname={pathname} />
      </View>
    </View>
  )
}

function BarButton({
  sf,
  md,
  label,
  badge = 0,
  onPress,
}: {
  sf: SFSymbol
  md: IconProps['md']
  label: string
  badge?: number
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={4}
      accessibilityRole="button"
      accessibilityLabel={badge > 0 ? `${label} (${badge})` : label}
      className="size-10 items-center justify-center rounded-full active:bg-accent"
    >
      <Icon sf={sf} md={md} size={19} color="primary" />
      {badge > 0 && (
        <View className="absolute top-1 right-1 min-w-4 items-center justify-center rounded-full bg-destructive px-1">
          <Text className="text-[10px] font-bold text-primary-foreground" style={{ fontVariant: ['tabular-nums'] }}>
            {badge > 99 ? '99+' : badge}
          </Text>
        </View>
      )}
    </Pressable>
  )
}

/** A tab the content shows, in clay while it does. */
function TabButton({
  href,
  sf,
  md,
  label,
  pathname,
}: {
  href: Tab
  sf: SFSymbol
  md: IconProps['md']
  label: string
  pathname: string
}) {
  const on = pathname === href.replace('/(tabs)', '') || pathname.startsWith(`${href.replace('/(tabs)', '')}/`)
  return (
    <Pressable
      onPress={() => openTab(href)}
      hitSlop={4}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
      className={`size-10 items-center justify-center rounded-full active:bg-accent ${on ? 'bg-accent' : ''}`}
    >
      <Icon sf={sf} md={md} size={18} color={on ? 'primary' : 'muted-foreground'} />
    </Pressable>
  )
}
