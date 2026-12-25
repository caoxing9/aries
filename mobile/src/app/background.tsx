import { useLocalSearchParams } from 'expo-router'
import { BackgroundWorkSheet } from '@/features/chat/BackgroundWork'

export default function BackgroundWorkPage() {
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  return <BackgroundWorkSheet agentId={agentId} />
}
