import { useLocalSearchParams } from 'expo-router'
import { ArtifactsScreen } from '@/features/chat/Artifacts'

export default function Artifacts() {
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  return <ArtifactsScreen agentId={agentId} />
}
