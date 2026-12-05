// Chats: every conversation on the computer (features/chats/ChatList); a
// search over their titles and workspaces. On a wide window the list is the
// sidebar beside this tab, which then says what to do.

import { Stack } from 'expo-router'
import { useState } from 'react'
import { Platform, Pressable, View } from 'react-native'
import { HostChip } from '@/components/HostChip'
import { hostFirst } from '@/components/TabStack'
import { Icon } from '@/components/Icon'
import { ChatList, compose } from '@/features/chats/ChatList'
import { EmptyDetail } from '@/features/layout/EmptyDetail'
import { usePullToSearch } from '@/lib/pullToSearch'
import { t, useZh } from '@/lib/i18n'
import { useLayout } from '@/lib/useLayout'

export default function Chats() {
  useZh()
  const [query, setQuery] = useState('')
  const pull = usePullToSearch('chats')
  const { mode } = useLayout()
  if (mode !== 'phone') return <EmptyDetail />

  return (
    // The list itself the screen's first view, no view around it: UIKit then follows its scrolling, and a pull
    // past its top opens the search.
    <>
      <Stack.Screen
        options={{
          title: t('Chats'),
          // iOS: the computer, then a new conversation (`Needs you` surfaces cleanly as a list banner when non-empty).
          unstable_headerRightItems: () =>
            hostFirst([
              {
                type: 'button',
                label: t('New conversation'),
                icon: { type: 'sfSymbol', name: 'square.and.pencil' },
                onPress: compose,
              },
            ]),
          headerRight: Platform.OS === 'ios' ? undefined : () => <AndroidActions />,
          // iOS: none taking room under the title; a pull on the list opens the search over it. Android: in the bar.
          headerSearchBarOptions:
            Platform.OS === 'ios'
              ? undefined
              : {
                  placeholder: t('Search'),
                  onChangeText: (e) => setQuery(e.nativeEvent.text),
                  onCancelButtonPress: () => setQuery(''),
                },
        }}
      />
      <ChatList query={query} contentInsetAdjustmentBehavior="automatic" {...pull} />
    </>
  )
}

function AndroidActions() {
  return (
    <View className="flex-row items-center gap-2">
      <HostChip />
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
