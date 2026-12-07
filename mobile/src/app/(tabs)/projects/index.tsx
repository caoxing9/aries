// Projects: each project a folding group of its conversations; a
// workspace with none yet starts one. Beside the title, + adds a project (a
// folder of the computer). A project's pull requests are on its
// conversations' header.

import { router, Stack } from 'expo-router'
import { Platform, Pressable, View } from 'react-native'
import { HostChip } from '@/components/HostChip'
import { hostFirst } from '@/components/TabStack'
import { Icon } from '@/components/Icon'
import { t, useZh } from '@/lib/i18n'
import { usePullToSearch } from '@/lib/pullToSearch'
import { ProjectList } from '@/features/projects/ProjectList'
import { newInProject, openWorkspace } from '@/features/projects/store'

export default function Projects() {
  useZh()
  const pull = usePullToSearch('projects')
  return (
    // The list the screen's first view (no view around it): UIKit follows its scrolling and keeps the search
    // out of sight until it is pulled down. The stack draws the grouped backdrop.
    <>
      <Stack.Screen
        options={{
          title: t('Projects'),
          // iOS: the computer, then the bar's own + button.
          unstable_headerRightItems: () =>
            hostFirst([
              {
                type: 'button',
                label: t('Add project'),
                icon: { type: 'sfSymbol', name: 'plus' },
                onPress: () => router.push('/add-project'),
              },
            ]),
          headerRight: Platform.OS === 'ios' ? undefined : () => <AndroidActions />,
          // No search field taking room under the title: on iOS a pull on the list opens the search over it, on
          // Android (whose lists do not pull past their top) the magnifier in the bar opens the same one.
        }}
      />
      <ProjectList
        query=""
        underBar
        conversations
        scroll={pull}
        onWorkspace={(w) => openWorkspace(w.id)}
        onProject={(p) => newInProject(p.id)}
      />
    </>
  )
}

function AndroidActions() {
  return (
    <View className="flex-row items-center gap-2">
      <HostChip />
      <Pressable
        onPress={() => router.push({ pathname: '/projects/search', params: { scope: 'projects' } })}
        accessibilityRole="button"
        accessibilityLabel={t('Search projects')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="magnifyingglass" md="search" size={18} />
      </Pressable>
      <Pressable
        onPress={() => router.push('/add-project')}
        accessibilityRole="button"
        accessibilityLabel={t('Add project')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="plus" md="add" size={18} />
      </Pressable>
    </View>
  )
}
