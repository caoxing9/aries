// A conversation: its timeline (the agent's work folded into lines), the
// first pending permission over the composer, and the composer.

import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, Text, TextInput, View } from 'react-native'
import { KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { describe, foldAs, type Row, rowKey, summarize } from '@sophon/core/fold'
import { type Agent, isRunning } from '@sophon/core/model'
import { conversationTitle } from '@sophon/core/sidebar'
import type { Item } from '@sophon/core/timeline'
import { Icon } from '@/components/Icon'
import { session, useActive, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

const NO_ITEMS: Item[] = []

export default function Chat() {
  useZh()
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  const agent = useApp((s) => s.agents[agentId])
  const timeline = useApp((s) => s.timelines[agentId])
  const items = timeline?.items ?? NO_ITEMS
  const running = agent ? isRunning(agent) : false
  const [open, setOpen] = useState<Record<string, boolean>>({})

  // On screen: its timeline loaded and kept live, its attention cleared.
  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: agentId })
      session()?.openAgent(agentId)
      return () => {
        if (useActive.getState().onScreen === agentId) useActive.setState({ onScreen: null })
      }
    }, [agentId]),
  )

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, 'quiet')
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open])

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen options={{ title: agent ? conversationTitle(agent) : '' }} />
      {timeline?.loading && items.length === 0 ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator />
        </View>
      ) : (
        <FlatList
          inverted
          data={rows}
          keyExtractor={rowKey}
          keyboardDismissMode="interactive"
          contentContainerClassName="px-4 pt-3 pb-4"
          onEndReached={() => void session()?.loadOlder(agentId)}
          onEndReachedThreshold={0.5}
          renderItem={({ item }) => <RowView row={item} items={items} onToggle={(id) => setOpen((o) => ({ ...o, [id]: !o[id] }))} />}
        />
      )}
      <Footer agent={agent} running={running} />
    </View>
  )
}

function RowView({ row, items, onToggle }: { row: Row; items: Item[]; onToggle: (id: string) => void }) {
  switch (row.kind) {
    case 'live':
      return (
        <View className="flex-row items-center gap-2 py-2">
          <ActivityIndicator size="small" />
          <Text className="text-sm text-muted-foreground">{t('Working')}</Text>
        </View>
      )
    case 'work':
    case 'group': {
      const words = describe(summarize(items.slice(row.group.start, row.group.end)))
      return (
        <Pressable onPress={() => onToggle(row.group.id)} className="flex-row items-center gap-2 py-1.5 active:opacity-60">
          <Icon sf="checkmark.circle" md="check-circle-outline" size={14} color="faint" />
          <Text className="flex-1 text-sm text-muted-foreground" numberOfLines={1}>
            {words}
          </Text>
          <Icon sf={row.group.open ? 'chevron.down' : 'chevron.right'} md={row.group.open ? 'expand-more' : 'chevron-right'} size={12} color="faint" />
        </Pressable>
      )
    }
    case 'changes':
    case 'made':
      return null
    case 'item':
      return <ItemView item={items[row.index]} grouped={row.grouped} />
  }
}

function ItemView({ item, grouped }: { item: Item | undefined; grouped: boolean }) {
  if (!item) return null
  switch (item.kind) {
    case 'user':
      return (
        <View className="items-end py-2">
          <View className="max-w-[85%] rounded-[18px] bg-bubble px-3.5 py-2.5">
            <Text selectable className="text-base text-foreground">
              {item.text}
            </Text>
          </View>
        </View>
      )
    case 'assistant':
      return (
        <Text selectable className="py-1.5 text-base text-foreground">
          {item.text}
        </Text>
      )
    case 'reasoning':
      return (
        <Text className="py-1 text-sm text-muted-foreground" numberOfLines={grouped ? 3 : 1}>
          {t('Thinking')}
        </Text>
      )
    case 'tool':
      return (
        <View className={`flex-row items-center gap-2 py-1 ${grouped ? 'pl-5' : ''}`}>
          <Icon sf="terminal" md="terminal" size={13} color="faint" />
          <Text className="flex-1 font-mono text-xs text-muted-foreground" numberOfLines={1}>
            {item.summary || item.name}
          </Text>
        </View>
      )
    case 'todo':
      return (
        <View className="gap-1 py-1.5">
          {item.lines.map((l, i) => (
            <Text key={i} className={`text-sm ${l.done ? 'text-faint line-through' : 'text-foreground'}`}>
              {l.done ? '✓ ' : '○ '}
              {l.text}
            </Text>
          ))}
        </View>
      )
    case 'error':
      return <Text className="py-1.5 text-sm text-destructive">{item.message}</Text>
    case 'notice':
      return <Text className="py-1 text-center text-xs text-muted-foreground">{t(item.message)}</Text>
    case 'retry':
      return <Text className="py-1 text-xs text-warning">{item.error}</Text>
  }
}

function Footer({ agent, running }: { agent: Agent | undefined; running: boolean }) {
  const insets = useSafeAreaInsets()
  const [text, setText] = useState('')
  const pending = agent?.pending[0]
  const send = () => {
    const words = text.trim()
    if (!agent || !words) return
    setText('')
    void session()?.sendMessage(agent.id, words, running ? { activeTurnBehavior: 'steer' } : {})
  }
  return (
    <KeyboardStickyView offset={{ opened: insets.bottom }}>
      {agent && pending && (
        <View className="mx-3 mb-2 gap-2 rounded-2xl border border-border bg-card p-3">
          <Text className="text-sm font-semibold text-foreground">{pending.title}</Text>
          {!!pending.description && (
            <Text className="font-mono text-xs text-muted-foreground" numberOfLines={6}>
              {pending.description}
            </Text>
          )}
          <View className="flex-row justify-end gap-2">
            <Pressable onPress={() => session()?.answerPermission(agent.id, pending.id, false)} className="rounded-full bg-secondary px-4 py-2 active:opacity-70">
              <Text className="text-sm font-medium text-foreground">{t('Deny')}</Text>
            </Pressable>
            <Pressable onPress={() => session()?.answerPermission(agent.id, pending.id, true)} className="rounded-full bg-primary px-4 py-2 active:opacity-80">
              <Text className="text-sm font-medium text-primary-foreground">{t('Allow')}</Text>
            </Pressable>
          </View>
        </View>
      )}
      <View className="mx-3 flex-row items-end gap-2 rounded-3xl border border-border bg-card px-3 py-2" style={{ marginBottom: insets.bottom + 6 }}>
        <TextInput
          value={text}
          onChangeText={setText}
          multiline
          placeholder={running ? t('Working · a message waits for this turn') : t('Message')}
          placeholderTextColorClassName="accent-faint"
          className="max-h-40 min-h-9 flex-1 py-2 text-base text-foreground"
        />
        {running && !text.trim() ? (
          <Pressable onPress={() => agent && session()?.stopAgent(agent.id)} className="mb-0.5 size-8 items-center justify-center rounded-full bg-foreground active:opacity-70">
            <View className="size-3 rounded-sm bg-background" />
          </Pressable>
        ) : (
          <Pressable onPress={send} disabled={!text.trim()} className={`mb-0.5 size-8 items-center justify-center rounded-full bg-primary ${text.trim() ? '' : 'opacity-40'}`}>
            <Icon sf="arrow.up" md="arrow-upward" size={16} color="primary-foreground" weight="semibold" />
          </Pressable>
        )}
      </View>
    </KeyboardStickyView>
  )
}
