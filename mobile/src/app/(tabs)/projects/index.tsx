// Projects: each project a folding group of its conversations; a
// workspace with none yet starts one. Beside the title, the pull requests and
// adding a project (a folder of the computer).

import { MenuView } from '@react-native-menu/menu'
import { router, Stack } from 'expo-router'
import { useState } from 'react'
import { Platform, Pressable, View } from 'react-native'
import { HostChip } from '@/components/HostChip'
import { hostFirst } from '@/components/TabStack'
import { Icon } from '@/components/Icon'
import { t, useZh } from '@/lib/i18n'
import { ProjectList } from '@/features/projects/ProjectList'
import { newInProject, openWorkspace } from '@/features/projects/store'

export default function Projects() {
  useZh()
  const [query, setQuery] = useState('')
  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Projects'),
          // iOS: the computer, then the bar's own buttons (pull requests; adding a project, from its menu).
          unstable_headerRightItems: () =>
            hostFirst([
              {
                type: 'button',
                label: t('Pull requests'),
                icon: { type: 'sfSymbol', name: 'arrow.triangle.pull' },
                onPress: () => router.push('/inbox'),
              },
              {
                type: 'menu',
                label: t('Add project'),
                icon: { type: 'sfSymbol', name: 'plus' },
                menu: {
                  items: [
                    {
                      type: 'action',
                      label: t('Add a folder of the computer'),
                      icon: { type: 'sfSymbol', name: 'folder.badge.plus' },
                      onPress: () => router.push('/add-project'),
                    },
                  ],
                },
              },
            ]),
          headerRight: Platform.OS === 'ios' ? undefined : () => <AndroidActions />,
          headerSearchBarOptions: {
            placeholder: t('Search projects'),
            placement: 'integratedButton',
            allowToolbarIntegration: false,
            onChangeText: (e) => setQuery(e.nativeEvent.text),
            onCancelButtonPress: () => setQuery(''),
          },
        }}
      />
      <ProjectList
        query={query}
        underBar
        conversations
        onWorkspace={(w) => openWorkspace(w.id)}
        onProject={(p) => newInProject(p.id)}
      />
    </View>
  )
}

function AndroidActions() {
  return (
    <View className="flex-row items-center gap-2">
      <HostChip />
      <RoundButton label={t('Pull requests')} onPress={() => router.push('/inbox')}>
        <Icon sf="arrow.triangle.pull" md="merge-type" size={17} />
      </RoundButton>
      <MenuView
        actions={[{ id: 'folder', title: t('Add a folder of the computer'), image: 'folder.badge.plus' }]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === 'folder') router.push('/add-project')
        }}
      >
        <View
          className="size-9 items-center justify-center rounded-full bg-secondary"
          accessibilityRole="button"
          accessibilityLabel={t('Add project')}
        >
          <Icon sf="plus" md="add" size={18} />
        </View>
      </MenuView>
    </View>
  )
}

function RoundButton({ label, onPress, children }: { label: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
    >
      {children}
    </Pressable>
  )
}
