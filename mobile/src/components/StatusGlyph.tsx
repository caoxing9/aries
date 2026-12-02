// A conversation's state, as a list marks it: working, waiting on you, failed.

import { View } from 'react-native'
import type { RowStatus } from '@aries/core/sidebar'
import { Icon } from './Icon'
import { WorkingMark } from './WorkingMark'

export function StatusGlyph({ status }: { status: RowStatus }) {
  // Working: Aries's mark being cast, as the Mac's sidebar has it.
  if (status === 'running') return <WorkingMark size={17} />
  if (status === 'needs-you') return <Icon sf="hand.raised.fill" md="pan-tool" size={16} color="warning" />
  if (status === 'failed') return <Icon sf="exclamationmark.circle.fill" md="error" size={16} color="destructive" />
  if (status === 'done') return <View className="size-2 rounded-full bg-primary" />
  return <Icon sf="bubble.left" md="chat-bubble-outline" size={16} color="faint" />
}
