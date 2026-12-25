import { useLocalSearchParams } from 'expo-router'
import { CollabOverviewSheet } from '@/features/orchestration/CollabOverviewSheet'

export default function CollabRoute() {
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  return <CollabOverviewSheet agentId={agentId} />
}
