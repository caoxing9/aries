import { View } from 'react-native'
import type { RowStatus } from '@aries/core/sidebar'
import { Icon } from './Icon'
import { WorkingMark } from './WorkingMark'

export function StatusGlyph({ status, hostId }: { status: RowStatus; hostId?: string }) {
  if (status === 'running') return <WorkingMark size={17} hostId={hostId} />
  if (status === 'needs-you') return <Icon sf="hand.raised.fill" md="pan-tool" size={16} color="warning" />
  if (status === 'waiting') return <Icon sf="clock" md="schedule" size={16} color="muted-foreground" />
  if (status === 'failed') return <Icon sf="exclamationmark.circle.fill" md="error" size={16} color="destructive" />
  if (status === 'done') return <View className="size-2 rounded-full bg-primary" />
  return <Icon sf="bubble.left" md="chat-bubble-outline" size={16} color="faint" />
}
