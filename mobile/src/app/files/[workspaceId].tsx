import { useLocalSearchParams } from 'expo-router'
import FolderScreen from '@/features/files/FolderScreen'

export default function Files() {
  const { workspaceId, dir } = useLocalSearchParams<{ workspaceId: string; dir?: string }>()
  return <FolderScreen workspaceId={workspaceId} dir={dir || '.'} />
}
