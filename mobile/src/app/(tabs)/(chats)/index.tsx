// Chats: every conversation on the computer, newest first, the pinned in a
// section of their own above the rest; a search over their titles and
// workspaces. Plain rows the width of the screen, as T3 Code's phone app
// lists threads.

import { router, Stack } from 'expo-router'
import { useMemo, useState } from 'react'
import { Keyboard, Platform, Pressable, SectionList, Text, View } from 'react-native'
import { conversationTitle, hiddenRuns, rowStatus } from '@aries/core/sidebar'
import { ago } from '@aries/core/time'
import type { Agent } from '@aries/core/model'
import { HostChip } from '@/components/HostChip'
import { hostFirst } from '@/components/TabStack'
import { Icon } from '@/components/Icon'
import { StatusGlyph } from '@/components/StatusGlyph'
import { session, useApp } from '@/lib/app'
import { useLink } from '@/lib/link'
import { usePullToSearch } from '@/lib/pullToSearch'
import { SwipeRow } from '@/components/SwipeRow'
import { archiveWithUndo } from '@/features/chat/store'
import { t, useZh } from '@/lib/i18n'
import { WorkingMark } from '@/components/WorkingMark'

const compose = () => {
  Keyboard.dismiss()
  router.push('/new')
}

export default function Chats() {
  useZh()
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const link = useLink()
  const loaded = useApp((s) => s.loaded)
  const [query, setQuery] = useState('')
  const pull = usePullToSearch('chats')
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
    const isPinned = (a: Agent) => !!(a.pinned || (a.workspaceId && workspaces[a.workspaceId]?.pinned))
    const pinned = shown.filter(isPinned)
    const rest = shown.filter((a) => !isPinned(a))
    // Headed only when there is something pinned: else one plain list, as before.
    if (!pinned.length) return rest.length ? [{ key: 'recent', title: '', data: rest }] : []
    return [
      { key: 'pinned', title: 'Pinned', data: pinned },
      ...(rest.length ? [{ key: 'recent', title: 'Recent', data: rest }] : []),
    ]
  }, [agents, workspaces, query])

  return (
    // The list itself the screen's first view, no view around it: UIKit then follows its scrolling, and a pull
    // past its top opens the search.
    <>
      <Stack.Screen
        options={{
          title: t('Chats'),
          // iOS: the computer, then a new conversation; search comes with a pull on the list.
          unstable_headerRightItems: () =>
            hostFirst([
              {
                type: 'button',
                label: t('New conversation'),
                icon: { type: 'sfSymbol', name: 'square.and.pencil' },
                onPress: compose,
              },
            ]),
          headerRight: Platform.OS === 'ios' ? undefined : () => <AndroidActions />,
          // iOS: none taking room under the title; a pull on the list opens the search over it. Android: in the bar.
          headerSearchBarOptions:
            Platform.OS === 'ios'
              ? undefined
              : {
                  placeholder: t('Search'),
                  onChangeText: (e) => setQuery(e.nativeEvent.text),
                  onCancelButtonPress: () => setQuery(''),
                },
        }}
      />
      <SectionList
        className="flex-1 bg-background"
        contentInsetAdjustmentBehavior="automatic"
        sections={sections}
        keyExtractor={(a) => a.id}
        keyboardDismissMode="on-drag"
        {...pull}
        stickySectionHeadersEnabled={false}
        contentContainerClassName="pb-8"
        renderSectionHeader={({ section }) =>
          section.title ? (
            <Text className="px-5 pt-4 pb-1 text-sm font-semibold text-muted-foreground" accessibilityRole="header">
              {t(section.title)}
            </Text>
          ) : null
        }
        renderItem={({ item, index, section }) => (
          <Row
            agent={item}
            last={index === section.data.length - 1}
            pinned={!!(item.pinned || (item.workspaceId && workspaces[item.workspaceId]?.pinned))}
            workspaceName={item.workspaceId ? (workspaces[item.workspaceId]?.name ?? '') : ''}
          />
        )}
        ListEmptyComponent={
          <View className="items-center gap-3 px-8 pt-20">
            {link.conn.status !== 'open' || !loaded ? (
              <>
                {link.phase !== 'offline' && link.phase !== 'failed' && <WorkingMark size={24} />}
                <Text className="text-center text-sm text-muted-foreground">
                  {link.phase === 'open' ? t('Connecting…') : link.label}
                </Text>
                {!!link.detail && (
                  <Text className="text-center text-xs text-muted-foreground" numberOfLines={3}>
                    {link.detail}
                  </Text>
                )}
              </>
            ) : (
              <Text className="text-center text-sm text-muted-foreground">
                {query.trim() ? t('No results') : t('No conversations yet')}
              </Text>
            )}
          </View>
        }
      />
    </>
  )
}

function AndroidActions() {
  return (
    <View className="flex-row items-center gap-2">
      <HostChip />
      <Pressable
        onPress={compose}
        accessibilityRole="button"
        accessibilityLabel={t('New conversation')}
        className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-60"
      >
        <Icon sf="square.and.pencil" md="edit" size={17} />
      </Pressable>
    </View>
  )
}

/**
 * A conversation: its title (two lines at most) and, at the right, what it
 * is doing when it is doing something, else how long ago; its workspace
 * under it. Pinned ones carry a pin.
 */
function Row({
  agent,
  last,
  pinned,
  workspaceName,
}: {
  agent: Agent
  last: boolean
  pinned: boolean
  workspaceName: string
}) {
  const s = session()
  const status = rowStatus(agent)
  return (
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
        className="bg-background active:bg-accent"
      >
        <View className="gap-1 px-5 py-2.5">
          <View className="flex-row items-start gap-3">
            <Text className="flex-1 text-base font-medium text-foreground" numberOfLines={2}>
              {pinned && (
                <>
                  <Icon sf="pin.fill" md="push-pin" size={11} color="muted-foreground" />{' '}
                </>
              )}
              {conversationTitle(agent)}
            </Text>
            <View className="h-[22px] min-w-5 items-end justify-center">
              {status === 'idle' ? (
                <Text className="text-[13px] text-faint" style={{ fontVariant: ['tabular-nums'] }}>
                  {ago(agent.updatedAt || agent.createdAt)}
                </Text>
              ) : (
                <StatusGlyph status={status} />
              )}
            </View>
          </View>
          {!!workspaceName && (
            <Text className="text-[13px] text-muted-foreground" numberOfLines={1}>
              {workspaceName}
            </Text>
          )}
        </View>
        {!last && <View className="ml-5 h-px bg-border" />}
      </Pressable>
    </SwipeRow>
  )
}
