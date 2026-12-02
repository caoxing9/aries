// A sub-agent's conversation, read only, kept fresh while it works.

import { Stack, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo } from 'react'
import { FlatList, View } from 'react-native'
import { foldAs, rowKey } from '@aries/core/fold'
import { RowView } from '@/features/chat/Rows'
import { loadSubTimeline, useChat } from '@/features/chat/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { WorkingMark } from '@/components/WorkingMark'

export default function SubagentPage() {
  useZh()
  const { parentId, id } = useLocalSearchParams<{ parentId: string; id: string }>()
  const parent = useApp((s) => s.agents[parentId])
  const sub = useChat((s) => s.subagents[parentId]?.find((x) => x.id === id))
  const timeline = useChat((s) => s.subTimelines[id])
  const running = sub?.status === 'running'
  useEffect(() => {
    void loadSubTimeline(parentId, id)
  }, [parentId, id])
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => void loadSubTimeline(parentId, id, true), 2000)
    return () => clearInterval(timer)
  }, [parentId, id, running])
  const items = timeline?.items ?? []
  const rows = useMemo(() => foldAs(items, false, {}, 'stream').reverse(), [items])
  if (!parent) return null
  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={{ title: sub?.title || t('Sub-agent') }} />
      {timeline?.loading && !items.length ? (
        <View className="flex-1 items-center justify-center">
          <WorkingMark size={24} />
        </View>
      ) : (
        <FlatList
          inverted
          data={rows}
          keyExtractor={rowKey}
          contentContainerClassName="px-4 pt-3 pb-8"
          renderItem={({ item }) => (
            <RowView row={item} items={items} agent={parent} onToggle={() => {}} onAttach={() => {}} subId={id} />
          )}
        />
      )}
    </View>
  )
}
