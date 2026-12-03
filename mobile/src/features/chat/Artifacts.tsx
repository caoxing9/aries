// What a conversation made, as the Mac's Artifacts page has it
// (`agent.artifacts.request`): the files its record says it wrote or named
// that are on the computer, newest first, by day; or those of every
// conversation of its project. A file opens on its page (`/file`): one in
// the conversation's workspace as the workspace's, one elsewhere as the
// conversation's artifact, which the service reads for it.

import { router, Stack } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Pressable, RefreshControl, SectionList, Text, View } from 'react-native'
import { fileSize } from '@aries/core/conversation'
import { Icon } from '@/components/Icon'
import { WorkingMark } from '@/components/WorkingMark'
import { Note } from '@/features/changes/parts'
import { iconOf } from '@/features/files/FolderScreen'
import { session, useActive, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

type Json = Record<string, unknown>

interface Artifact {
  path: string
  name: string
  folder: string
  size: number
  /** Unix ms. */
  modified: number
}

function artifactOf(v: Json): Artifact | null {
  const path = typeof v.path === 'string' ? v.path : ''
  if (!path) return null
  return {
    path,
    name: typeof v.name === 'string' && v.name ? v.name : path.slice(path.lastIndexOf('/') + 1),
    folder: typeof v.folder === 'string' ? v.folder : '',
    size: typeof v.sizeBytes === 'number' ? v.sizeBytes : 0,
    modified: typeof v.modifiedAt === 'number' ? v.modifiedAt : 0,
  }
}

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (ms: number) => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function dayOf(ms: number): string {
  const d = new Date(ms)
  const days = Math.round(
    (new Date(new Date().toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000,
  )
  if (days === 0) return t('Today')
  if (days === 1) return t('Yesterday')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function ArtifactsScreen({ agentId }: { agentId: string }) {
  useZh()
  const agent = useApp((s) => s.agents[agentId])
  const cwd = useApp((s) => (agent?.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined))
  const open = useApp((s) => s.conn.status === 'open')
  const host = useActive((a) => a.session)
  const [project, setProject] = useState(false)
  const [list, setList] = useState<Artifact[] | null>(null)
  const [error, setError] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(async () => {
    const c = session()?.client
    if (!c) return
    try {
      const p = await c.request('agent.artifacts.request', { agentId, scope: project ? 'project' : 'agent' })
      const raw = Array.isArray(p.artifacts) ? (p.artifacts as Json[]) : []
      setList(raw.map(artifactOf).filter((a): a is Artifact => !!a))
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
      setList((l) => l ?? [])
    }
  }, [agentId, project])

  useEffect(() => {
    setList(null)
    if (open && host) void load()
  }, [load, open, host])

  const sections = useMemo(() => {
    const out: { title: string; data: Artifact[] }[] = []
    for (const a of list ?? []) {
      const day = dayOf(a.modified)
      if (out.at(-1)?.title !== day) out.push({ title: day, data: [] })
      out.at(-1)!.data.push(a)
    }
    return out
  }, [list])

  const show = (a: Artifact) => {
    const inside = cwd && agent?.workspaceId && a.path.startsWith(`${cwd}/`)
    if (inside)
      router.push({
        pathname: '/file',
        params: { workspaceId: agent.workspaceId!, path: a.path.slice(cwd.length + 1), size: String(a.size) },
      })
    else
      router.push({
        pathname: '/file',
        params: {
          artifactOf: agentId,
          dir: a.path.slice(0, a.path.lastIndexOf('/')),
          path: a.path.slice(a.path.lastIndexOf('/') + 1),
          size: String(a.size),
        },
      })
  }

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen options={{ title: t('Artifacts') }} />
      <SectionList
        sections={sections}
        keyExtractor={(a) => a.path}
        contentInsetAdjustmentBehavior="automatic"
        stickySectionHeadersEnabled={false}
        contentContainerClassName="pb-12"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true)
              await load()
              setRefreshing(false)
            }}
          />
        }
        ListHeaderComponent={
          agent?.workspaceId ? (
            <View className="mx-4 mt-3 mb-1 flex-row rounded-full bg-secondary p-0.5">
              {[false, true].map((p) => (
                <Pressable
                  key={String(p)}
                  onPress={() => setProject(p)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: project === p }}
                  className={`h-8 flex-1 items-center justify-center rounded-full ${project === p ? 'bg-card' : ''}`}
                >
                  <Text
                    className={`text-[13px] font-medium ${project === p ? 'text-foreground' : 'text-muted-foreground'}`}
                  >
                    {p ? t('This project') : t('This conversation')}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : undefined
        }
        renderSectionHeader={({ section }) => (
          <Text className="px-8 pt-5 pb-1.5 text-xs font-medium text-muted-foreground">{section.title}</Text>
        )}
        renderItem={({ item, index, section }) => (
          <Row
            artifact={item}
            first={index === 0}
            last={index === section.data.length - 1}
            onPress={() => show(item)}
          />
        )}
        ListEmptyComponent={
          list === null ? (
            <View className="items-center pt-24">
              <WorkingMark size={24} />
            </View>
          ) : error ? (
            <Note icon={{ sf: 'exclamationmark.circle', md: 'error-outline' }} text={error} tone="destructive" />
          ) : (
            <Note
              icon={{ sf: 'square.stack.3d.up', md: 'layers' }}
              text={`${t('Nothing made yet')}\n${t('Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer')}`}
            />
          )
        }
      />
    </View>
  )
}

function Row({
  artifact,
  first,
  last,
  onPress,
}: {
  artifact: Artifact
  first: boolean
  last: boolean
  onPress: () => void
}) {
  const icon = iconOf({ isDir: false, path: artifact.path })
  return (
    <Pressable
      onPress={onPress}
      className={`mx-4 flex-row items-center gap-3 bg-card px-4 py-2.5 active:bg-accent ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : 'border-b border-border'}`}
    >
      <View className="w-6 items-center">
        <Icon sf={icon.sf as never} md={icon.md as never} size={19} color="muted-foreground" />
      </View>
      <View className="flex-1 gap-0.5">
        <Text className="text-base text-foreground" numberOfLines={1} ellipsizeMode="middle">
          {artifact.name}
        </Text>
        <Text className="text-xs text-faint" numberOfLines={1} ellipsizeMode="head">
          {[artifact.folder, artifact.size ? fileSize(artifact.size) : ''].filter(Boolean).join(' · ')}
        </Text>
      </View>
      <Text className="font-mono text-xs text-faint">{clock(artifact.modified)}</Text>
      <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
    </Pressable>
  )
}
