// One changed file's diff (`features/changes`): params `workspaceId`, `path`.

import { useLocalSearchParams } from 'expo-router'
import DiffScreen from '@/features/changes/DiffScreen'

export default function Diff() {
  const { workspaceId, path } = useLocalSearchParams<{ workspaceId: string; path: string }>()
  return <DiffScreen workspaceId={workspaceId} path={path} />
}
