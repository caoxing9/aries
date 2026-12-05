// The search a pull on Chats or Projects opens, in that tab's own stack: the
// field at the top with the keyboard up, ✕ beside it back to the list; under
// it the conversations (`scope` chats) or the projects and their
// conversations (projects) that match. A result pressed closes the search and
// opens over the list, so Back from it is the list.

import { router, Stack, useLocalSearchParams } from 'expo-router'
import { useMemo, useState } from 'react'
import { FlatList, Pressable, Text, View } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { placeName } from '@aries/core/attention'
import { conversationTitle, hiddenRuns } from '@aries/core/sidebar'
import { ago } from '@aries/core/time'
import { Icon } from '@/components/Icon'
import { ProjectList } from '@/features/projects/ProjectList'
import { SearchField } from '@/features/projects/SearchField'
import { newInProject, openWorkspace } from '@/features/projects/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import type { SearchScope } from '@/lib/pullToSearch'

/** Out of the search, back to the list, then `go` from there. */
const leave = (go?: () => void) => {
  void KeyboardController.dismiss()
  router.back()
  go?.()
}

const openChat = (agentId: string) => leave(() => router.push({ pathname: '/chat/[agentId]', params: { agentId } }))

export default function Search() {
  useZh()
  const { scope } = useLocalSearchParams<{ scope?: SearchScope }>()
  const insets = useSafeAreaInsets()
  const [query, setQuery] = useState('')
  return (
    <View
      className={`flex-1 ${scope === 'projects' ? 'bg-grouped' : 'bg-background'}`}
      style={{ paddingTop: insets.top + 8 }}
    >
      <Stack.Screen options={{ headerShown: false, animation: 'fade' }} />
      <View className="flex-row items-center pr-4">
        <View className="flex-1">
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder={scope === 'projects' ? t('Search projects') : t('Search')}
            autoFocus
          />
        </View>
        <Pressable
          onPress={() => leave()}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
          className="mb-2 size-10 items-center justify-center rounded-full bg-secondary active:opacity-60"
        >
          <Icon sf="xmark" md="close" size={15} weight="semibold" />
        </Pressable>
      </View>
      {scope === 'projects' ? (
        <ProjectList
          query={query}
          conversations
          bottomInset={insets.bottom + 16}
          onConversation={openChat}
          onWorkspace={(w) => leave(() => openWorkspace(w.id))}
          onProject={(p) => leave(() => newInProject(p.id))}
        />
      ) : (
        <Chats query={query} bottom={insets.bottom + 16} />
      )}
    </View>
  )
}

/** The conversations whose title, workspace or project has `query` in it, the latest first. */
function Chats({ query, bottom }: { query: string; bottom: number }) {
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const projects = useApp((s) => s.projects)
  const found = useMemo(() => {
    const all = Object.values(agents)
    const hidden = hiddenRuns(all)
    const q = query.trim().toLowerCase()
    return all
      .filter((a) => !a.archived && !a.parentId && !hidden.has(a.id))
      .filter((a) => {
        if (!q) return true
        const w = a.workspaceId ? workspaces[a.workspaceId] : undefined
        return [conversationTitle(a), w?.name ?? '', w?.projectName ?? ''].some((f) => f.toLowerCase().includes(q))
      })
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt))
  }, [agents, workspaces, query])
  return (
    <FlatList
      data={found}
      keyExtractor={(a) => a.id}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      contentContainerStyle={{ paddingBottom: bottom }}
      renderItem={({ item }) => {
        const w = item.workspaceId ? workspaces[item.workspaceId] : undefined
        const place = w ? placeName(w, projects) : ''
        return (
          <Pressable onPress={() => openChat(item.id)} className="gap-1 px-5 py-2.5 active:bg-accent">
            <View className="flex-row items-start gap-3">
              <Text className="flex-1 text-base font-medium text-foreground" numberOfLines={2}>
                {conversationTitle(item)}
              </Text>
              <Text className="pt-0.5 text-sm text-muted-foreground">{ago(item.updatedAt || item.createdAt)}</Text>
            </View>
            {!!place && (
              <Text className="text-sm text-muted-foreground" numberOfLines={1}>
                {place}
              </Text>
            )}
          </Pressable>
        )
      }}
      ListEmptyComponent={
        <Text className="px-8 pt-16 text-center text-sm text-muted-foreground">
          {query.trim() ? t('No results') : t('No conversations yet')}
        </Text>
      }
    />
  )
}
