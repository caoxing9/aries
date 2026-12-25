import { useLocalSearchParams } from 'expo-router'
import InboxScreen from '@/features/github/InboxScreen'

export default function Inbox() {
  const { root } = useLocalSearchParams<{ root?: string }>()
  return <InboxScreen root={root || undefined} />
}
