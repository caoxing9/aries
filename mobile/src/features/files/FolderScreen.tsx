// A folder of a workspace: its folders first, then its files with their
// sizes; a folder pushes this page again, deeper, a file pushes its page.
// Editing files is the computer's.

import * as Clipboard from 'expo-clipboard'
import { router, Stack } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native'
import { fileSize } from '@aries/core/conversation'
import { Icon } from '@/components/Icon'
import { RowMenu, rowLongPress } from '@/components/RowMenu'
import { notify } from '@/lib/notice'
import { useActive, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { Note, TwoLineTitle, useRefreshColors } from '@/features/changes/parts'
import { type Entry, kindOf, listDir, nameOf, ROOT } from './api'
import { WorkingMark } from '@/components/WorkingMark'

/** The icon of an entry, by what it is. */
export function iconOf(entry: { isDir: boolean; path: string }): { sf: string; md: string } {
  if (entry.isDir) return { sf: 'folder.fill', md: 'folder' }
  const kind = kindOf(entry.path)
  const lower = entry.path.toLowerCase()
  if (kind === 'image' || kind === 'svg') return { sf: 'photo', md: 'image' }
  if (lower.endsWith('.pdf')) return { sf: 'doc.richtext', md: 'picture-as-pdf' }
  if (kind === 'page')
    return /\.(mp3|m4a|aac|wav|flac|aiff?)$/.test(lower)
      ? { sf: 'music.note', md: 'audiotrack' }
      : { sf: 'film', md: 'movie' }
  if (kind === 'markdown') return { sf: 'doc.richtext', md: 'article' }
  return { sf: 'doc.text', md: 'description' }
}

export default function FolderScreen({ workspaceId, dir }: { workspaceId: string; dir: string }) {
  useZh()
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const loaded = useApp((s) => s.loaded)
  const open = useApp((s) => s.conn.status === 'open')
  const host = useActive((a) => a.session)
  const cwd = workspace?.directory
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const refreshColors = useRefreshColors()

  const load = useCallback(async () => {
    if (!cwd) return
    try {
      setEntries(await listDir(cwd, dir))
      setError(undefined)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [cwd, dir])

  useEffect(() => {
    if (open && host) void load()
  }, [load, open, host])

  const title = dir === ROOT ? (workspace?.name ?? t('Files')) : nameOf(dir)
  const subtitle =
    dir === ROOT ? workspace?.projectName : dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : workspace?.name

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen options={{ title, headerTitle: () => <TwoLineTitle title={title} subtitle={subtitle} /> }} />
      <FlatList
        data={entries ?? []}
        keyExtractor={(e) => e.path}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="pt-4 pb-12"
        refreshControl={
          <RefreshControl
            {...refreshColors}
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true)
              await load()
              setRefreshing(false)
            }}
          />
        }
        renderItem={({ item, index }) => (
          <Row
            entry={item}
            first={index === 0}
            last={index === (entries?.length ?? 0) - 1}
            onPress={() =>
              item.isDir
                ? router.push({ pathname: '/files/[workspaceId]', params: { workspaceId, dir: item.path } })
                : router.push({ pathname: '/file', params: { workspaceId, path: item.path, size: String(item.size) } })
            }
          />
        )}
        ListEmptyComponent={
          !workspace && loaded ? (
            <Note icon={{ sf: 'questionmark.folder', md: 'folder-off' }} text={t('This workspace is gone')} />
          ) : error ? (
            <Note icon={{ sf: 'exclamationmark.circle', md: 'error-outline' }} text={error} tone="destructive" />
          ) : entries === null ? (
            <View className="items-center pt-24">
              <WorkingMark size={24} />
            </View>
          ) : (
            <Note icon={{ sf: 'folder', md: 'folder-open' }} text={t('This folder is empty')} />
          )
        }
      />
    </View>
  )
}

function Row({ entry, first, last, onPress }: { entry: Entry; first: boolean; last: boolean; onPress: () => void }) {
  const icon = iconOf(entry)
  return (
    <RowMenu
      items={[
        { label: t('Open'), run: onPress },
        { label: t('Copy path'), run: () => void Clipboard.setStringAsync(entry.path).then(() => notify('Copied')) },
      ]}
    >
      <Pressable
        onPress={onPress}
        onLongPress={rowLongPress}
        className={`mx-4 flex-row items-center gap-3 bg-card px-4 py-3 active:bg-accent ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : 'border-b border-border'}`}
      >
        <View className="w-6 items-center">
          <Icon
            sf={icon.sf as never}
            md={icon.md as never}
            size={19}
            color={entry.isDir ? 'primary' : 'muted-foreground'}
          />
        </View>
        <Text className="flex-1 text-base text-foreground" numberOfLines={1} ellipsizeMode="middle">
          {entry.name}
        </Text>
        {!entry.isDir && <Text className="text-xs text-faint">{fileSize(entry.size)}</Text>}
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
      </Pressable>
    </RowMenu>
  )
}
