// A file (`features/files`): params `workspaceId`, `path` (within it); or a conversation's artifact anywhere,
// `artifactOf` (the conversation), `dir` (its folder) and `path` (its name).

import { useLocalSearchParams } from 'expo-router'
import FileScreen from '@/features/files/FileScreen'

export default function File() {
  const { workspaceId, path, size, dir, artifactOf } = useLocalSearchParams<{
    workspaceId?: string
    path: string
    size?: string
    dir?: string
    artifactOf?: string
  }>()
  return (
    <FileScreen
      workspaceId={workspaceId}
      path={path}
      size={size ? Number(size) : undefined}
      dir={dir}
      artifactOf={artifactOf}
    />
  )
}
