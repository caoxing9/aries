// A workspace's uncommitted changes (`features/changes`).

import { useLocalSearchParams } from 'expo-router'
import ChangesScreen from '@/features/changes/ChangesScreen'

export default function Changes() {
  const { workspaceId } = useLocalSearchParams<{ workspaceId: string }>()
  return <ChangesScreen workspaceId={workspaceId} />
}
