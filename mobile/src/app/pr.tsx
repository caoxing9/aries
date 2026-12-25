import { useLocalSearchParams } from 'expo-router'
import type { PullRequestTab } from '@aries/core/github'
import PullRequestScreen from '@/features/github/PullRequestScreen'

export default function PullRequest() {
  const { repo, number, agentId, tab, url } = useLocalSearchParams<{
    repo: string
    number: string
    agentId?: string
    tab?: string
    url?: string
  }>()
  const initialTab: PullRequestTab | undefined = tab === 'code' || tab === 'checks' ? tab : undefined
  return <PullRequestScreen repo={repo} number={Number(number)} agentId={agentId} initialTab={initialTab} url={url} />
}
