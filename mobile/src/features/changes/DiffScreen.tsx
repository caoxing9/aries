// One changed file's diff, unified, to read: its name over its folder in
// the header, kept live with the workspace's changes.

import { Stack } from 'expo-router'
import { useMemo } from 'react'
import { View } from 'react-native'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { splitPath } from './diff'
import { DiffView } from './DiffView'
import { Note, TwoLineTitle } from './parts'
import { useWorkspaceChanges } from './store'
import { WorkingMark } from '@/components/WorkingMark'

export default function DiffScreen({ workspaceId, path }: { workspaceId: string; path: string }) {
  useZh()
  const cwd = useApp((s) => s.workspaces[workspaceId]?.directory)
  const changes = useWorkspaceChanges(cwd)
  const file = changes.files.find((f) => f.path === path)
  const files = useMemo(() => (file ? [file] : []), [file])
  const { name, dir } = splitPath(path)
  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={{ title: name, headerTitle: () => <TwoLineTitle title={name} subtitle={dir} /> }} />
      {!changes.loaded && !changes.error ? (
        <View className="flex-1 items-center justify-center">
          <WorkingMark size={24} />
        </View>
      ) : changes.error && !file ? (
        <Note icon={{ sf: 'exclamationmark.circle', md: 'error-outline' }} text={changes.error} tone="destructive" />
      ) : !file || (file.hunks.length === 0 && file.status === 'ok') ? (
        <Note icon={{ sf: 'checkmark.circle', md: 'check-circle-outline' }} text={t('No changes')} />
      ) : (
        <DiffView files={files} />
      )}
    </View>
  )
}
