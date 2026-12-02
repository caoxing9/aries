// Chats: every conversation on the computer, pinned first, newest first;
// a search over their titles and workspaces.

import { router, Stack } from 'expo-router'
import { useMemo, useState } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import { conversationTitle, hiddenRuns, rowStatus } from '@aries/core/sidebar'
import { ago } from '@aries/core/time'
import type { Agent } from '@aries/core/model'
import { withHostChip } from '@/components/TabStack'
import { StatusGlyph } from '@/components/StatusGlyph'
import { session, useApp } from '@/lib/app'
import { SwipeRow } from '@/components/SwipeRow'
import { archiveWithUndo } from '@/features/chat/store'
import { NewConversationButton } from '@/features/projects/NewButton'
import { t, useZh } from '@/lib/i18n'
import { WorkingMark } from '@/components/WorkingMark'

export default function Chats() {
  const zh = useZh()
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const conn = useApp((s) => s.conn)
  const loaded = useApp((s) => s.loaded)
  const [query, setQuery] = useState('')
  const sections = useMemo(() => {
    const all = Object.values(agents)
    const hidden = hiddenRuns(all)
    const q = query.trim().toLowerCase()
    const shown = all
      .filter((a) => !a.archived && !a.parentId && !hidden.has(a.id))
      .filter((a) => {
        if (!q) return true
        const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
        return [conversationTitle(a), w?.name ?? '', w?.projectName ?? ''].some((f) => f.toLowerCase().includes(q))
      })
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))
    const pinned = shown.filter((a) => a.pinned || (a.workspaceId && workspaces[a.workspaceId]?.pinned))
    const recent = shown.filter((a) => !pinned.includes(a))
    return [
      ...(pinned.length ? [{ key: 'pinned', title: t('Pinned'), data: pinned }] : []),
      ...(recent.length ? [{ key: 'recent', title: t('Recent'), data: recent }] : []),
    ]
    // The language too: the sections' titles are in it.
  }, [agents, workspaces, query, zh])

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Chats'),
          ...withHostChip(),
          // Search is the bar's own magnifier (iOS 26), not a field of its own under the title:
          // the list keeps the room. Kept in the bar, out of the toolbar the tabs would share.
          headerSearchBarOptions: {
            placeholder: t('Search'),
            placement: 'integratedButton',
            allowToolbarIntegration: false,
            onChangeText: (e) => setQuery(e.nativeEvent.text),
            onCancelButtonPress: () => setQuery(''),
          },
        }}
      />
      <SectionList
        contentInsetAdjustmentBehavior="automatic"
        sections={sections}
        keyExtractor={(a) => a.id}
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled={false}
        contentContainerClassName="pb-32"
        renderSectionHeader={({ section }) => <Text className="px-6 pt-4 pb-1.5 text-xs font-medium text-muted-foreground uppercase">{section.title}</Text>}
        renderItem={({ item, index, section }) => (
          <Row agent={item} first={index === 0} last={index === section.data.length - 1} workspaceName={item.workspaceId ? (workspaces[item.workspaceId]?.name ?? '') : ''} />
        )}
        ListEmptyComponent={
          <View className="items-center gap-3 px-8 pt-20">
            {conn.status !== 'open' || !loaded ? (
              <>
                <WorkingMark size={24} />
                <Text className="text-center text-sm text-muted-foreground">{conn.status === 'closed' ? t("Can't reach the computer · retrying") : t('Connecting…')}</Text>
              </>
            ) : (
              <Text className="text-center text-sm text-muted-foreground">{t('No conversations yet')}</Text>
            )}
          </View>
        }
      />
      <NewConversationButton />
    </View>
  )
}

function Row({ agent, first, last, workspaceName }: { agent: Agent; first: boolean; last: boolean; workspaceName: string }) {
  const s = session()
  return (
    // The card's corners clip what the swipe shows behind the row.
    <View className={`mx-4 overflow-hidden bg-card ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : ''}`}>
      <SwipeRow
        leading={[
          {
            label: agent.pinned ? t('Unpin') : t('Pin'),
            icon: agent.pinned ? { sf: 'pin.slash.fill', md: 'push-pin' } : { sf: 'pin.fill', md: 'push-pin' },
            tone: 'bg-primary',
            run: () => s?.pinAgent(agent.id, !agent.pinned),
          },
        ]}
        trailing={[
          {
            label: t('Archive'),
            icon: { sf: 'archivebox.fill', md: 'archive' },
            tone: 'bg-destructive',
            run: () => void archiveWithUndo(agent.id),
          },
        ]}
      >
        <Pressable
          onPress={() => router.push({ pathname: '/chat/[agentId]', params: { agentId: agent.id } })}
          className="flex-row items-center gap-3 bg-card pl-4 active:bg-accent"
        >
          <View className="w-5 items-center">
            <StatusGlyph status={rowStatus(agent)} />
          </View>
          <View className={`flex-1 flex-row items-center gap-3 py-3 pr-4 ${last ? '' : 'border-b border-border'}`}>
            <View className="flex-1 gap-0.5">
              <Text className="text-base text-foreground" numberOfLines={1}>
                {conversationTitle(agent)}
              </Text>
              {!!workspaceName && (
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {workspaceName}
                </Text>
              )}
            </View>
            <Text className="text-xs text-faint">{ago(agent.updatedAt || agent.createdAt)}</Text>
          </View>
        </Pressable>
      </SwipeRow>
    </View>
  )
}
