import { router, Stack } from 'expo-router'
import { useCallback } from 'react'
import { Platform, Pressable, View } from 'react-native'
import type { Project, Workspace } from '@aries/core/model'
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
  const handleWorkspace = useCallback((w: Workspace) => openWorkspace(w.id), [])
  const handleProject = useCallback((p: Project) => newInProject(p.id), [])
  return (
    <>
      <Stack.Screen
        options={{
          title: t('Projects'),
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
        }}
      />
      <ProjectList
        query=""
        underBar
        conversations
        scroll={pull}
        onWorkspace={handleWorkspace}
        onProject={handleProject}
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
