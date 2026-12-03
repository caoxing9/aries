// Beside the sidebar with no conversation open (the Chats tab on a wide
// window): what to do, and a new conversation; with the sidebar put away or
// floating, the way to bring it back.

import { Stack } from 'expo-router'
import { Pressable, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { compose } from '@/features/chats/ChatList'
import { t, useZh } from '@/lib/i18n'
import { toggleSidebar, useLayout, useSidebar } from '@/lib/useLayout'
import { SidebarButton } from './SidebarButton'

export function EmptyDetail() {
  useZh()
  const { mode, atFold } = useLayout()
  const hidden = useSidebar((s) => s.hidden)
  const away = mode === 'overlay' || (hidden && !atFold)
  return (
    <View className="flex-1 items-center justify-center bg-background px-10">
      <View className="w-full max-w-[360px] items-center gap-3">
        <Stack.Screen options={{ title: '', headerLeft: () => <SidebarButton /> }} />
        <Icon sf="sidebar.left" md="view-sidebar" size={34} color="faint" />
        <Text className="text-center text-lg font-semibold text-foreground">{t('Select a conversation')}</Text>
        <Text className="text-center text-sm text-muted-foreground">
          {away
            ? t('Show the conversations to open one, or start a new one.')
            : t('Pick one in the list, or start a new one.')}
        </Text>
        <View className="mt-2 flex-row gap-2">
          {away && (
            <Pressable
              onPress={() => toggleSidebar(mode)}
              accessibilityRole="button"
              className="rounded-full bg-secondary px-4 py-2 active:opacity-70"
            >
              <Text className="text-[15px] font-medium text-foreground">{t('Show conversations')}</Text>
            </Pressable>
          )}
          <Pressable
            onPress={compose}
            accessibilityRole="button"
            className="rounded-full bg-primary px-4 py-2 active:opacity-80"
          >
            <Text className="text-[15px] font-semibold text-primary-foreground">{t('New conversation')}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  )
}
