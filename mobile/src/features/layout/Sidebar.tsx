// The sidebar on a wide window: the conversations, the one open beside it
// picked; over them its title, the way to put it away and a new
// conversation, a search field always there (no pull to open it, as on a
// phone); under them the computer in use and the other tabs, which a
// conversation open beside the sidebar covers.

import { usePathname } from 'expo-router'
import { useState } from 'react'
import { Pressable, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { SFSymbol } from 'expo-symbols'
import { HostChip } from '@/components/HostChip'
import { Icon, type IconProps } from '@/components/Icon'
import { ChatList, compose } from '@/features/chats/ChatList'
import { t, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { toggleSidebar, useLayout } from '@/lib/useLayout'
import { openBeside, openTab, type Tab } from './navigate'

export function Sidebar() {
  useZh()
  const insets = useSafeAreaInsets()
  const c = useColors()
  const { mode, atFold } = useLayout()
  const pathname = usePathname()
  const [query, setQuery] = useState('')
  const selected = pathname.startsWith('/chat/') ? decodeURIComponent(pathname.slice('/chat/'.length)) : undefined
  return (
    <View className="flex-1 bg-background" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-1 pl-5 pr-2 pt-2 pb-1">
        <Text className="flex-1 text-[22px] font-bold text-foreground" accessibilityRole="header" numberOfLines={1}>
          {t('Chats')}
        </Text>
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
          className="flex-1 text-[16px] text-foreground"
          accessibilityLabel={t('Search')}
        />
      </View>
      <ChatList
        query={query}
        selected={selected}
        onOpen={(id) => openBeside(id, pathname)}
        keyboardShouldPersistTaps="handled"
      />
      <View
        className="flex-row items-center gap-1 border-t border-border px-3 pt-2"
        style={{ paddingBottom: Math.max(insets.bottom, 8) }}
      >
        <View className="shrink grow items-start">
          <HostChip />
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
  onPress,
}: {
  sf: SFSymbol
  md: IconProps['md']
  label: string
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={4}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="size-10 items-center justify-center rounded-full active:bg-accent"
    >
      <Icon sf={sf} md={md} size={19} color="primary" />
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
