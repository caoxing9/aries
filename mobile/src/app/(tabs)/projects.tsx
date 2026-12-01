// Projects: each project a folding group of its workspaces; a workspace
// opens its latest conversation. Beside the title, the pull requests and
// adding a project (a folder of the computer).

import { MenuView } from '@react-native-menu/menu'
import { router } from 'expo-router'
import { useState } from 'react'
import { Pressable, View } from 'react-native'
import { LargeHeader } from '@/components/Header'
import { HostChip } from '@/components/HostChip'
import { Icon } from '@/components/Icon'
import { t, useZh } from '@/lib/i18n'
import { ProjectList } from '@/features/projects/ProjectList'
import { SearchField } from '@/features/projects/SearchField'
import { newInProject, openWorkspace } from '@/features/projects/store'

export default function Projects() {
  useZh()
  const [query, setQuery] = useState('')
  return (
    <View className="flex-1 bg-grouped">
      <ProjectList
        query={query}
        onWorkspace={(w) => openWorkspace(w.id)}
        onProject={(p) => newInProject(p.id)}
        header={
          <View>
            <LargeHeader
              title={t('Projects')}
              trailing={
                <View className="flex-row items-center gap-2">
                  <RoundButton label={t('Pull requests')} onPress={() => router.push('/inbox')}>
                    <Icon sf="arrow.triangle.pull" md="merge-type" size={17} />
                  </RoundButton>
                  <MenuView
                    actions={[{ id: 'folder', title: t('Add a folder of the computer'), image: 'folder.badge.plus' }]}
                    onPressAction={({ nativeEvent }) => {
                      if (nativeEvent.event === 'folder') router.push('/add-project')
                    }}
                  >
                    <View className="size-9 items-center justify-center rounded-full bg-secondary" accessibilityRole="button" accessibilityLabel={t('Add project')}>
                      <Icon sf="plus" md="add" size={18} />
                    </View>
                  </MenuView>
                  {/* The computer rightmost, where every tab has it. */}
                  <HostChip />
                </View>
              }
            />
            <SearchField value={query} onChange={setQuery} placeholder={t('Search projects')} />
          </View>
        }
      />
    </View>
  )
}

function RoundButton({ label, onPress, children }: { label: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60">
      {children}
    </Pressable>
  )
}
