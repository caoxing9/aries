// Pull requests that involve the user, through the computer's `gh`: open,
// drafts, merged or closed; by repository (the projects here first, in
// each those asking for a review first); more on request. With `root` (a
// project's folder) all of that project's repository's instead.

import { router, Stack, useFocusEffect } from 'expo-router'
import { useCallback, useMemo } from 'react'
import { Pressable, RefreshControl, SectionList, Text, View } from 'react-native'
import { ago } from '@aries/core/time'
import { Icon } from '@/components/Icon'
import { t, tn, useZh } from '@/lib/i18n'
import { HeaderButton, useRefreshColors } from '@/features/changes/parts'
import { byRepository, INBOX_MAX, type InboxItem, inboxOf, localOf } from './model'
import { Chip, Message, Segmented, stateMark } from './parts'
import {
  inboxLimit,
  inboxLoadMore,
  inboxOpened,
  listKey,
  refreshInbox,
  setInboxFilter,
  setMine,
  useGitHub,
} from './store'
import { WorkingMark } from '@/components/WorkingMark'

type Pick = 'open' | 'draft' | 'merged' | 'closed'

export default function InboxScreen({ root }: { root?: string } = {}) {
  useZh()
  const filter = useGitHub((s) => s.filter)
  const mine = useGitHub((s) => s.mine) && !!root
  const key = listKey(filter.state, root, mine)
  const answer = useGitHub((s) => s.data[key])
  const loading = useGitHub((s) => !!s.loading[key])
  const refreshColors = useRefreshColors()
  useGitHub((s) => s.limits)

  useFocusEffect(useCallback(() => inboxOpened(root), [root]))

  const inbox = useMemo(() => (answer?.ok ? inboxOf(answer.data, filter.state) : null), [answer, filter.state])
  const sections = useMemo(() => {
    if (!inbox) return []
    // An older Aries on the computer has the merged among a project's closed ones: those apart.
    const items = inbox.items.filter((i) => (!filter.drafts || i.draft) && (!root || i.state === filter.state))
    return byRepository(inbox.local, items).map(([repo, data]) => {
      const root = localOf(inbox.local, repo)
      return { key: repo, repo, project: root ? root.slice(root.lastIndexOf('/') + 1) : undefined, data }
    })
  }, [inbox, filter.drafts, filter.state, root])
  const limit = inboxLimit(filter.state, root)
  const more = !!inbox && inbox.items.length >= limit && limit < INBOX_MAX

  const pick: Pick = filter.drafts ? 'draft' : filter.state
  const empty = mine
    ? t('No pull requests of yours here')
    : filter.drafts
      ? t('No drafts')
      : filter.state === 'merged'
        ? t('No merged pull requests')
        : filter.state === 'closed'
          ? t('No closed pull requests')
          : root
            ? t('No open pull requests')
            : t('No open pull requests involve you')

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Pull requests'),
          headerRight: () =>
            loading ? (
              <WorkingMark size={24} />
            ) : (
              <HeaderButton sf="arrow.clockwise" md="refresh" label={t('Refresh')} onPress={() => refreshInbox(root)} />
            ),
        }}
      />
      <SectionList
        sections={sections}
        keyExtractor={(i) => `${i.repo}#${i.number}`}
        stickySectionHeadersEnabled={false}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="pb-16"
        refreshControl={<RefreshControl {...refreshColors} refreshing={false} onRefresh={() => refreshInbox(root)} />}
        ListHeaderComponent={
          <View className="px-4 pt-3 pb-1">
            <Segmented<Pick>
              value={pick}
              onChange={(v) =>
                setInboxFilter(v === 'draft' ? { state: 'open', drafts: true } : { state: v, drafts: false }, root)
              }
              options={[
                { value: 'open', label: t('Open') },
                { value: 'draft', label: t('Draft') },
                { value: 'merged', label: t('Merged') },
                { value: 'closed', label: t('Closed') },
              ]}
            />
            {!!root && (
              <Pressable
                onPress={() => setMine(!mine, root)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('Only pull requests you opened')}
                accessibilityState={{ selected: mine }}
                className={`mt-3 flex-row items-center gap-1.5 self-end rounded-full px-3 py-1.5 active:opacity-70 ${mine ? 'bg-primary' : 'bg-card'}`}
              >
                <Icon
                  sf="person"
                  md="person-outline"
                  size={13}
                  color={mine ? 'primary-foreground' : 'muted-foreground'}
                />
                <Text
                  className={`text-[13px] font-medium ${mine ? 'text-primary-foreground' : 'text-muted-foreground'}`}
                >
                  {t('Mine')}
                </Text>
              </Pressable>
            )}
          </View>
        }
        renderSectionHeader={({ section }) => (
          <View className="flex-row items-center gap-2 px-6 pt-5 pb-1.5">
            <Icon
              sf={section.project ? 'folder' : 'arrow.triangle.pull'}
              md={section.project ? 'folder' : 'merge-type'}
              size={13}
              color="muted-foreground"
            />
            <Text className="text-[13px] font-semibold text-foreground" numberOfLines={1}>
              {section.project ?? section.repo}
            </Text>
            {!!section.project && (
              <Text className="flex-shrink text-xs text-faint" numberOfLines={1}>
                {section.repo}
              </Text>
            )}
            <Text className="text-xs text-faint">{section.data.length}</Text>
          </View>
        )}
        renderItem={({ item, index, section }) => (
          <Row item={item} first={index === 0} last={index === section.data.length - 1} />
        )}
        ListFooterComponent={
          more ? (
            <View className="items-center pt-5">
              <Pressable
                onPress={() => inboxLoadMore(root)}
                disabled={loading}
                className="rounded-full bg-card px-5 py-2.5 active:opacity-70"
              >
                <Text className="text-sm font-medium text-primary">{loading ? t('Loading…') : t('Load more')}</Text>
              </Pressable>
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          !answer ? (
            loading ? (
              <View className="items-center gap-3 pt-20">
                <WorkingMark size={24} />
                <Text className="text-sm text-muted-foreground">{t('Loading pull requests…')}</Text>
              </View>
            ) : (
              <Message text={t('Pull requests show here')} />
            )
          ) : !answer.ok ? (
            <View className="items-center gap-3 px-8 pt-16">
              <Icon sf="exclamationmark.circle" md="error-outline" size={28} color="destructive" />
              <Text className="text-center text-sm text-destructive">{tn(answer.error)}</Text>
            </View>
          ) : (
            <Message text={empty} />
          )
        }
      />
    </View>
  )
}

function Row({ item, first, last }: { item: InboxItem; first: boolean; last: boolean }) {
  const mark = stateMark(item.state, item.draft)
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/pr', params: { repo: item.repo, number: String(item.number) } })}
      className={`mx-4 flex-row items-center gap-3 bg-card px-4 py-3 active:bg-accent ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : 'border-b border-border'}`}
    >
      <Icon sf={mark.sf as never} md={mark.md as never} size={17} color={mark.tone} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-medium text-foreground" numberOfLines={2}>
          {item.title}
        </Text>
        <View className="flex-row items-center gap-1.5">
          <Text className="flex-shrink text-xs text-muted-foreground" numberOfLines={1}>
            #{item.number} · {item.author} · {ago(item.updatedAt)}
          </Text>
          {item.reviewRequested && <Chip label={t('Review requested')} tone="warning" />}
          {item.draft && <Chip label={t('Draft')} />}
        </View>
      </View>
      <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
    </Pressable>
  )
}
