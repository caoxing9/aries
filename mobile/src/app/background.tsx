// The agent's work outside its turn, each piece (a sheet, opened from the
// line at the conversation's end).

import { useLocalSearchParams } from 'expo-router'
import { BackgroundWorkSheet } from '@/features/chat/BackgroundWork'

export default function BackgroundWorkPage() {
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  return <BackgroundWorkSheet agentId={agentId} />
}
