// A file of a workspace (`features/files`): params `workspaceId`, `path`.

import { useLocalSearchParams } from 'expo-router'
import FileScreen from '@/features/files/FileScreen'

export default function File() {
  const { workspaceId, path, size } = useLocalSearchParams<{ workspaceId: string; path: string; size?: string }>()
  return <FileScreen workspaceId={workspaceId} path={path} size={size ? Number(size) : undefined} />
}
