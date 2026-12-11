// The conversations, newest first, the pinned in a section of their own
// above the rest, and with groups made (a customer, a matter; on the
// desktop or here) each group's in its own: the Chats tab's list on a phone, the sidebar's beside the
// conversation on a wide window (an iPad, an unfolded iPhone Duo). Plain
// rows the width of their column, as T3 Code's phone app lists threads.

import { router } from 'expo-router'
import { memo, useCallback, useMemo, type ComponentProps } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'
import { placeName } from '@aries/core/attention'
import { conversationTitle, groupOf, hiddenRuns, type RowStatus } from '@aries/core/sidebar'
import type { Agent } from '@aries/core/model'
import { AgoText } from '@/components/AgoText'
import { Icon } from '@/components/Icon'
import { StatusGlyph } from '@/components/StatusGlyph'
import { promptName } from '@/components/NamePrompt'
import { rowLongPress, SwipeRow } from '@/components/SwipeRow'
import { WorkingMark } from '@/components/WorkingMark'
import { choose } from '@/features/chat/Rows'
import { archiveWithUndo } from '@/features/chat/store'
import { ProviderStack } from '@/features/orchestration/ProviderStack'
import { indexSupervisedWorkers, rowStatusFromWorkers, summarizeSquadFromWorkers } from '@/features/orchestration/store'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useLink } from '@/lib/link'

const NO_WORKERS: Agent[] = []

/** A new conversation, pushed over what is open. */
export function compose() {
  void KeyboardController.dismiss()
  router.push('/new')
}

/** `own`: a group the user made, its title their words (not translated). */
type Section = { key: string; title: string; own?: boolean; data: Agent[] }

/** The conversations matching `query` (title, workspace, project), the pinned first. */
export function useChatSections(query: string): Section[] {
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const groups = useApp((s) => s.sidebarGroups)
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
    // By the groups made: each with conversations in it, then those in none.
    if (groups.length) {
      const grouped: Section[] = groups
        .map((g) => ({ key: `group:${g.id}`, title: g.name, own: true, data: rest.filter((a) => a.group === g.id) }))
        .filter((g) => g.data.length)
      const none = rest.filter((a) => !groupOf(groups, a))
      return [
        ...(pinned.length ? [{ key: 'pinned', title: 'Pinned', data: pinned }] : []),
        ...grouped,
        ...(none.length ? [{ key: 'ungrouped', title: 'Ungrouped', data: none }] : []),
      ]
    }
    // Headed only when there is something pinned: else one plain list, as before.
    if (!pinned.length) return rest.length ? [{ key: 'recent', title: '', data: rest }] : []
    return [
      { key: 'pinned', title: 'Pinned', data: pinned },
      ...(rest.length ? [{ key: 'recent', title: 'Recent', data: rest }] : []),
    ]
  }, [agents, workspaces, groups, query])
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
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const projects = useApp((s) => s.projects)
  const workersByParent = useMemo(() => indexSupervisedWorkers(agents), [agents])

  const renderSectionHeader = useCallback(
    ({ section }: { section: Section }) =>
      section.title ? (
        <Text className="px-5 pt-4 pb-1 text-sm font-semibold text-muted-foreground" accessibilityRole="header">
          {section.own ? section.title : t(section.title)}
        </Text>
      ) : null,
    [],
  )

  const renderItem = useCallback(
    ({ item, index, section }: { item: Agent; index: number; section: Section }) => {
      const childWorkers = workersByParent.get(item.id) ?? NO_WORKERS
      const status = rowStatusFromWorkers(item, childWorkers)
      const squad = summarizeSquadFromWorkers(item, childWorkers)
      const hasSquad = squad.workers.length > 0 || squad.paused

      let squadText = ''
      let squadTone = 'text-muted-foreground'
      if (squad.paused) {
        squadText = t('Paused')
        squadTone = 'font-medium text-destructive'
      } else if (squad.waitingCount > 0) {
        squadText = tf('{} needs you', squad.waitingCount)
        squadTone = 'font-medium text-warning'
      } else if (squad.runningCount > 0) {
        squadText = tf('{} running', squad.runningCount)
        squadTone = 'font-medium text-primary'
      } else if (squad.failedCount > 0) {
        squadText = t('Failed')
        squadTone = 'font-medium text-destructive'
      } else if (squad.workers.length > 0) {
        const countLabel = tf(squad.workers.length === 1 ? '{} worker' : '{} workers', squad.workers.length)
        squadText =
          squad.additions > 0 || squad.deletions > 0
            ? `${countLabel} · +${squad.additions} −${squad.deletions}`
            : countLabel
      }

      return (
        <Row
          agentId={item.id}
          title={conversationTitle(item)}
          timestamp={item.updatedAt || item.createdAt}
          ownPinned={item.pinned}
          pinned={!!(item.pinned || (item.workspaceId && workspaces[item.workspaceId]?.pinned))}
          // Where it runs as the desktop says it: the project (renamed or not), a worktree's branch; not the workspace's
          // own name, which for a project's folder is only the first conversation it was made for.
          workspaceName={
            item.workspaceId && workspaces[item.workspaceId] ? placeName(workspaces[item.workspaceId], projects) : ''
          }
          status={status}
          hasSquad={hasSquad}
          squadText={squadText}
          squadTone={squadTone}
          participantKey={squad.participantProviders.slice(0, 3).join(',')}
          last={index === section.data.length - 1}
          selected={item.id === selected}
          onOpen={onOpen}
        />
      )
    },
    [workersByParent, workspaces, projects, selected, onOpen],
  )

  return (
    <SectionList
      className="flex-1 bg-background"
      sections={sections}
      keyExtractor={keyOf}
      keyboardDismissMode="on-drag"
      stickySectionHeadersEnabled={false}
      contentContainerClassName="pb-8"
      windowSize={9}
      maxToRenderPerBatch={12}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      renderSectionHeader={renderSectionHeader}
      renderItem={renderItem}
      ListEmptyComponent={<ChatListEmpty searching={!!query.trim()} />}
      {...props}
    />
  )
}

/**
 * The empty list's words: connecting, or nothing there. The only part that reads the link (its state,
 * its round trip), so the link's updates never re-render a list that has conversations in it.
 */
function ChatListEmpty({ searching }: { searching: boolean }) {
  const link = useLink()
  const loaded = useApp((s) => s.loaded)
  return (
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
          {searching ? t('No results') : t('No conversations yet')}
        </Text>
      )}
    </View>
  )
}

const keyOf = (a: Agent) => a.id
const openPushed = (id: string) => router.push({ pathname: '/chat/[agentId]', params: { agentId: id } })

/**
 * A conversation: its title (two lines at most) and, at the right, what it
 * is doing when it is doing something, else how long ago; its workspace
 * under it. Pinned ones carry a pin. Picked (open beside the sidebar): on a
 * rounded fill, as a sidebar's selection is drawn.
 */
const Row = memo(function Row({
  agentId,
  title,
  timestamp,
  ownPinned,
  pinned,
  workspaceName,
  status,
  hasSquad,
  squadText,
  squadTone,
  participantKey,
  last,
  selected,
  onOpen,
}: {
  agentId: string
  title: string
  timestamp: string
  ownPinned: boolean
  pinned: boolean
  workspaceName: string
  status: RowStatus
  hasSquad: boolean
  squadText: string
  squadTone: string
  participantKey: string
  last: boolean
  selected: boolean
  onOpen: (id: string) => void
}) {
  useZh()
  const pinLabel = ownPinned ? t('Unpin') : t('Pin')
  const archiveLabel = t('Archive')
  const renameLabel = t('Rename')
  const moveLabel = t('Move to group')
  const grouping = useApp((s) => s.sidebarGroups.length > 0)
  const participantProviders = useMemo(() => (participantKey ? participantKey.split(',') : []), [participantKey])
  const leading = useMemo(
    () => [
      {
        label: pinLabel,
        icon: ownPinned
          ? { sf: 'pin.slash.fill' as const, md: 'push-pin' as const }
          : { sf: 'pin.fill' as const, md: 'push-pin' as const },
        tone: 'bg-primary',
        run: () => session()?.pinAgent(agentId, !ownPinned),
      },
    ],
    [agentId, ownPinned, pinLabel],
  )
  const trailing = useMemo(
    () => [
      {
        label: archiveLabel,
        icon: { sf: 'archivebox.fill' as const, md: 'archive' as const },
        tone: 'bg-destructive',
        run: () => void archiveWithUndo(agentId),
      },
    ],
    [agentId, archiveLabel],
  )

  const more = useMemo(
    () => [
      {
        label: renameLabel,
        run: () => promptName(renameLabel, title, (name) => void session()?.renameAgent(agentId, name)),
      },
      // Groups are turned on and made on the desktop; here, once there are some.
      ...(grouping ? [{ label: moveLabel, run: () => moveToGroup(agentId) }] : []),
    ],
    [agentId, title, renameLabel, moveLabel, grouping],
  )

  return (
    <SwipeRow leading={leading} more={more} trailing={trailing}>
      <Pressable
        onPress={() => onOpen(agentId)}
        onLongPress={rowLongPress}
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
              {title}
            </Text>
            <View className="h-[22px] min-w-5 items-end justify-center">
              {status === 'idle' ? (
                <AgoText at={timestamp} className="text-[13px] text-faint" />
              ) : (
                <StatusGlyph status={status} />
              )}
            </View>
          </View>
          {(!!workspaceName || hasSquad) && (
            <View className="flex-row items-center gap-1.5">
              {!!workspaceName && (
                <Text className="shrink text-[13px] text-muted-foreground" numberOfLines={1}>
                  {workspaceName}
                </Text>
              )}
              {!!workspaceName && hasSquad && <Text className="text-[13px] text-faint">·</Text>}
              {hasSquad && (
                <View className="flex-row items-center gap-1.5">
                  {participantProviders.length > 0 && (
                    <ProviderStack
                      providerIds={participantProviders}
                      size={12}
                      ringClass={selected ? 'border-accent' : 'border-background'}
                    />
                  )}
                  <Text
                    className={`text-[12.5px] ${squadTone}`}
                    numberOfLines={1}
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {squadText}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>
        {!last && <View className={`ml-5 h-px ${selected ? '' : 'bg-border'}`} />}
      </Pressable>
    </SwipeRow>
  )
})

/** A conversation's "Move to group": the groups made (its own marked), none, or a new one. */
function moveToGroup(agentId: string): void {
  const s = session()
  if (!s) return
  const { sidebarGroups: groups, agents } = s.store.getState()
  const current = agents[agentId]?.group
  choose(t('Move to group'), [
    ...groups.map((g) => ({
      label: g.id === current ? `✓ ${g.name}` : g.name,
      run: () => s.setAgentGroup(agentId, g.id),
    })),
    ...(current ? [{ label: t('No group'), run: () => s.setAgentGroup(agentId, null) }] : []),
    { label: t('New group…'), run: () => promptName(t('New group'), '', (name) => s.addGroupWith(name, agentId)) },
  ])
}
