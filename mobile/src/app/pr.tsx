// One pull request (`features/github`): params `repo` (`owner/name`),
// `number`, and `agentId` when opened from a conversation.

import { useLocalSearchParams } from 'expo-router'
import PullRequestScreen from '@/features/github/PullRequestScreen'

export default function PullRequest() {
  const { repo, number, agentId } = useLocalSearchParams<{ repo: string; number: string; agentId?: string }>()
  return <PullRequestScreen repo={repo} number={Number(number)} agentId={agentId} />
}
