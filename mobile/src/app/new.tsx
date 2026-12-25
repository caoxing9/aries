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
  const [listing, setListing] = useState(false)
  const [afresh, setAfresh] = useState(!params.workspaceId && !params.projectId && !params.path)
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
  const empty = useApp((s) => s.loaded && !Object.keys(s.projects).length && !Object.keys(s.workspaces).length)

  const c = useColors()
  const choosing = !(workspace || project) && !(place && !loaded) && !(empty && !place)
  const title = (
    <Stack.Screen
      options={{ title: t('New conversation'), headerStyle: { backgroundColor: choosing ? c.grouped : c.background } }}
    />
  )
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
