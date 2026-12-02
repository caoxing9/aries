// Pull requests that involve the user (`features/github`); with param
// `root` (a project's folder) that project's.

import { useLocalSearchParams } from 'expo-router'
import InboxScreen from '@/features/github/InboxScreen'

export default function Inbox() {
  const { root } = useLocalSearchParams<{ root?: string }>()
  return <InboxScreen root={root || undefined} />
}
