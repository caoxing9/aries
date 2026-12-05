// A new conversation: the workspace to start it in (searchable, by
// project), then its draft. Opened with a workspace (`workspaceId`) or a
// project that has none yet (`projectId`), it starts at the draft. Opened
// with nowhere given (the compose button), it starts at the draft too: a
// new worktree of the project last worked in, from its main branch.

import { Stack, router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { NEW_DRAFT, setDraft } from '@/features/chat/store'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { Draft } from '@/features/projects/Draft'
import { ProjectList } from '@/features/projects/ProjectList'
import { SearchField } from '@/features/projects/SearchField'
import { loadLastPlace, useLastPlace } from '@/features/projects/store'
import { WorkingMark } from '@/components/WorkingMark'

type Place = { workspaceId: string } | { projectId: string } | null

export default function NewConversation() {
  useZh()
  // `prompt`: words to start with (GitHub's Ask, a link); `path`: the project of that folder.
  const params = useLocalSearchParams<{ workspaceId?: string; projectId?: string; prompt?: string; path?: string }>()
  const byPath = useApp((s) =>
    params.path
      ? Object.values(s.projects).find((p) => p.rootPath.replace(/\/+$/, '') === params.path!.replace(/\/+$/, ''))
      : undefined,
  )
  const [place, setPlace] = useState<Place>(() =>
    params.workspaceId
      ? { workspaceId: params.workspaceId }
      : params.projectId
        ? { projectId: params.projectId }
        : null,
  )
  useEffect(() => {
    if (params.prompt) setDraft(NEW_DRAFT, params.prompt)
  }, [params.prompt])
  useEffect(() => {
    if (!place && byPath) setPlace({ projectId: byPath.id })
  }, [place, byPath])
  // Opened with nowhere given (the compose button): the workspace last worked in, so the keyboard is up at once;
  // the row over the composer changes it. Once the list was asked for, it stays.
  const [listing, setListing] = useState(false)
  // And a new piece of work, so a worktree of its own there (a git project's; the row over the composer has
  // the workspace itself), until a place is picked by hand.
  const [afresh, setAfresh] = useState(!params.workspaceId && !params.projectId && !params.path)
  // The workspace last worked in on this phone (a conversation opened or started there), while it is still
  // there; else the one with the latest activity.
  useEffect(loadLastPlace, [])
  const last = useLastPlace((s) => s.workspaceId)
  const recent = useApp((s) =>
    last && s.workspaces[last] && !s.workspaces[last].archiving
      ? last
      : Object.values(s.workspaces).reduce<string | undefined>(
          (best, w) => (!best || w.activityAt > s.workspaces[best].activityAt ? w.id : best),
          undefined,
        ),
  )
  useEffect(() => {
    if (!place && !listing && !params.path && recent) setPlace({ workspaceId: recent })
  }, [place, listing, params.path, recent])
  const [query, setQuery] = useState('')
  const workspace = useApp((s) => (place && 'workspaceId' in place ? s.workspaces[place.workspaceId] : undefined))
  const project = useApp((s) => (place && 'projectId' in place ? s.projects[place.projectId] : undefined))
  const loaded = useApp((s) => s.loaded)
  // Nothing on the computer yet: the draft at once, in a new folder of its own (Draft's `fresh`).
  const empty = useApp((s) => s.loaded && !Object.keys(s.projects).length && !Object.keys(s.workspaces).length)

  const c = useColors()
  // The bar in the colour of what is under it: the list's grouped backdrop, or the draft's plain one.
  const choosing = !(workspace || project) && !(place && !loaded) && !(empty && !place)
  const title = (
    <Stack.Screen
      options={{ title: t('New conversation'), headerStyle: { backgroundColor: choosing ? c.grouped : c.background } }}
    />
  )
  // Not here yet: the lists are on their way.
  if (place && !workspace && !project && !loaded) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        {title}
        <WorkingMark size={24} />
      </View>
    )
  }
  if (workspace || project || (empty && !place)) {
    return (
      <>
        {title}
        <Draft
          workspace={workspace}
          project={project}
          fresh={!workspace && !project}
          newWorktree={afresh}
          onChangePlace={() => {
            setAfresh(false)
            // Nothing to list yet: a folder of the computer's to add instead.
            if (!workspace && !project) return router.push('/add-project')
            setListing(true)
            setPlace(null)
          }}
          onPickWorkspace={(workspaceId) => {
            setAfresh(false)
            setPlace({ workspaceId })
          }}
        />
      </>
    )
  }
  return (
    <View className="flex-1 bg-grouped">
      {title}
      <ProjectList
        query={query}
        bottomInset={32}
        underBar
        onWorkspace={(w) => setPlace({ workspaceId: w.id })}
        onProject={(p) => setPlace({ projectId: p.id })}
        header={
          <View className="pt-2">
            <SearchField value={query} onChange={setQuery} placeholder={t('Search workspaces')} />
          </View>
        }
      />
    </View>
  )
}
