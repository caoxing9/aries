// A tool call opened: what it was and what came of it.

import { useLocalSearchParams } from 'expo-router'
import { ScrollView, Text, View } from 'react-native'
import { targetShown } from '@aries/core/fold'
import { toolVerb } from '@aries/core/tools'
import { ToolBody } from '@/features/chat/ToolBody'
import { ToolGlyph } from '@/features/chat/Rows'
import { useChat } from '@/features/chat/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

export default function ToolSheet() {
  useZh()
  const { agentId, index, subId } = useLocalSearchParams<{ agentId: string; index: string; subId?: string }>()
  const mainItem = useApp((s) => s.timelines[agentId]?.items[Number(index)])
  const subItem = useChat((s) => (subId ? s.subTimelines[subId]?.items[Number(index)] : undefined))
  const subs = useChat((s) => s.subagents[agentId])
  const item = subId ? subItem : mainItem
  if (item?.kind !== 'tool') return null
  const prefix = `${item.callId}:`
  const matched = !subId && subs ? subs.filter((x) => x.id === item.callId || x.id.startsWith(prefix)) : []
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-4 px-4 pt-6 pb-4"
    >
      <View className="flex-row items-center gap-2">
        <ToolGlyph kind={item.detailType} name={item.name} size={16} />
        <Text className="text-sm font-semibold text-foreground">{toolVerb(item.detailType, item.name)}</Text>
        <Text selectable className="flex-1 font-mono text-sm text-foreground">
          {item.summary.trim() ? targetShown(item.detailType, item.summary) : item.name}
        </Text>
        <Text className="text-xs text-muted-foreground">
          {item.status === 'running' ? t('Running') : item.status === 'failed' ? t('Failed') : ''}
        </Text>
      </View>
      <ToolBody tool={item} agentId={agentId} subagents={matched} />
    </ScrollView>
  )
}
