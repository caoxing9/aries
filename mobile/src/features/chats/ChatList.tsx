// The conversations, newest first, the pinned in a section of their own
// above the rest: the Chats tab's list on a phone, the sidebar's beside the
// conversation on a wide window (an iPad, an unfolded iPhone Duo). Plain
// rows the width of their column, as T3 Code's phone app lists threads.

import { router } from 'expo-router'
import { useMemo, type ComponentProps } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'
import { conversationTitle, hiddenRuns, rowStatus } from '@aries/core/sidebar'
import { ago } from '@aries/core/time'
import type { Agent } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { StatusGlyph } from '@/components/StatusGlyph'
import { SwipeRow } from '@/components/SwipeRow'
import { WorkingMark } from '@/components/WorkingMark'
import { archiveWithUndo } from '@/features/chat/store'
import { session, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { useLink } from '@/lib/link'

/** A new conversation, pushed over what is open. */
export function compose() {
  void KeyboardController.dismiss()
  router.push('/new')
}

type Section = { key: string; title: string; data: Agent[] }

/** The conversations matching `query` (title, workspace, project), the pinned first. */
export function useChatSections(query: string): Section[] {
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  return useMemo(() => {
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
}

type ListProps = Omit<ComponentProps<typeof SectionList<Agent, Section>>, 'sections' | 'renderItem'>

/**
 * The list. `selected`: the conversation open beside it (the sidebar's), drawn picked.
 * `onOpen`: what a row does; pushes the conversation by default.
 */
export function ChatList({
  query,
  selected,
  onOpen = openPushed,
  ...props
}: ListProps & { query: string; selected?: string; onOpen?: (id: string) => void }) {
  useZh()
  const sections = useChatSections(query)
  const workspaces = useApp((s) => s.workspaces)
  const link = useLink()
  const loaded = useApp((s) => s.loaded)
  return (
    <SectionList
      className="flex-1 bg-background"
      sections={sections}
      keyExtractor={(a) => a.id}
      keyboardDismissMode="on-drag"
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
          selected={item.id === selected}
          onOpen={onOpen}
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
      {...props}
    />
  )
}

const openPushed = (id: string) => router.push({ pathname: '/chat/[agentId]', params: { agentId: id } })

/**
 * A conversation: its title (two lines at most) and, at the right, what it
 * is doing when it is doing something, else how long ago; its workspace
 * under it. Pinned ones carry a pin. Picked (open beside the sidebar): on a
 * rounded fill, as a sidebar's selection is drawn.
 */
function Row({
  agent,
  last,
  selected,
  onOpen,
  pinned,
  workspaceName,
}: {
  agent: Agent
  last: boolean
  selected: boolean
  onOpen: (id: string) => void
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
        onPress={() => onOpen(agent.id)}
        className="bg-background active:bg-accent"
        accessibilityState={{ selected }}
      >
        <View className={`gap-1 py-2.5 ${selected ? 'mx-2 rounded-xl bg-accent px-3' : 'px-5'}`}>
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
        {!last && <View className={`ml-5 h-px ${selected ? '' : 'bg-border'}`} />}
      </Pressable>
    </SwipeRow>
  )
}
