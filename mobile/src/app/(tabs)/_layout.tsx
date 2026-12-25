import { Redirect } from 'expo-router'
import { NativeTabs } from 'expo-router/native-tabs'
import { Platform } from 'react-native'
import { useHosts } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'

export default function TabsLayout() {
  useZh()
  const c = useColors()
  if (!useHosts((s) => s.current !== null)) return <Redirect href="/connect" />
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
