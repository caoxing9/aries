// The home screen's tabs, the system's own (Liquid Glass on iOS 26).

import { Redirect } from 'expo-router'
import { NativeTabs } from 'expo-router/native-tabs'
import { Platform } from 'react-native'
import { useHosts } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'

export default function TabsLayout() {
  useZh()
  const c = useColors()
  // No computer paired: how to pair one.
  if (!useHosts((s) => s.current !== null)) return <Redirect href="/connect" />
  // Android's bar takes its colours from the wallpaper (Material You) unless told otherwise, which sets a
  // tinted bar and pill against the app's warm greys: the app's own here, the pill in its pressed grey.
  const android =
    Platform.OS === 'android'
      ? {
          backgroundColor: c.background,
          indicatorColor: c.accent,
          rippleColor: c.accent,
          iconColor: { default: c['muted-foreground'], selected: c.primary },
          labelStyle: { default: { color: c['muted-foreground'] }, selected: { color: c.primary } },
          badgeBackgroundColor: c.destructive,
        }
      : {}
  return (
    // The selected tab in clay, as the rest of the app's accents; not the system's blue.
    <NativeTabs tintColor={c.primary} {...android}>
      <NativeTabs.Trigger name="(chats)">
        <NativeTabs.Trigger.Icon sf="bubble.left.and.bubble.right" md="chat" />
        <NativeTabs.Trigger.Label>{t('Chats')}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="projects">
        <NativeTabs.Trigger.Icon sf="folder" md="folder" />
        <NativeTabs.Trigger.Label>{t('Projects')}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="usage">
        <NativeTabs.Trigger.Icon sf="chart.bar" md="bar_chart" />
        <NativeTabs.Trigger.Label>{t('Usage')}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="settings">
        <NativeTabs.Trigger.Icon sf="gearshape" md="settings" />
        <NativeTabs.Trigger.Label>{t('Settings')}</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  )
}
