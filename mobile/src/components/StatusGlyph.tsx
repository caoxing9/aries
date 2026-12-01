// A conversation's state, as a list marks it: working, waiting on you, failed.

import { ActivityIndicator, View } from 'react-native'
import { useCSSVariable } from 'uniwind'
import type { RowStatus } from '@sophon/core/sidebar'
import { Icon } from './Icon'

export function StatusGlyph({ status }: { status: RowStatus }) {
  const primary = useCSSVariable('--color-primary')
  if (status === 'running') return <ActivityIndicator size="small" color={typeof primary === 'string' ? primary : undefined} />
  if (status === 'needs-you') return <Icon sf="hand.raised.fill" md="pan-tool" size={16} color="warning" />
  if (status === 'failed') return <Icon sf="exclamationmark.circle.fill" md="error" size={16} color="destructive" />
  if (status === 'done') return <View className="size-2 rounded-full bg-primary" />
  return <Icon sf="bubble.left" md="chat-bubble-outline" size={16} color="faint" />
}
