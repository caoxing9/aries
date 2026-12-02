// Adding a project from the phone: the computer's folders, browsed from its
// home folder (a tap goes in, the arrow goes up) or found by name, and the
// folder shown added as a project.

import { Stack, router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { folderName } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { session } from '@/lib/app'
import { notify } from '@/lib/notice'
import { t, tf, useZh } from '@/lib/i18n'
import { SearchField } from '@/features/projects/SearchField'
import { findFolders, hostHome, listFolders, parentOf } from '@/features/projects/store'
import { WorkingMark } from '@/components/WorkingMark'

export default function AddProject() {
  useZh()
  const insets = useSafeAreaInsets()
  const [cwd, setCwd] = useState<string | null>(null)
  const [folders, setFolders] = useState<string[] | null>(null)
  const [error, setError] = useState<string>()
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<string[] | null>(null)
  const [adding, setAdding] = useState(false)
  const asked = useRef(0)

  useEffect(() => {
    void hostHome().then(setCwd)
  }, [])

  // The folder shown: its folders.
  useEffect(() => {
    if (!cwd) return
    let live = true
    setFolders(null)
    setError(undefined)
    listFolders(cwd)
      .then((list) => live && setFolders(list))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [cwd])

  // What is typed: a path (`/…`, `~/…`), else a name in the folder shown.
  const searching = !!query.trim()
  useEffect(() => {
    const q = query.trim()
    if (!q || !cwd) return setFound(null)
    const seq = ++asked.current
    const path = q.startsWith('/') || q.startsWith('~') ? q : `${cwd.replace(/\/+$/, '')}/${q}`
    const timer = setTimeout(() => {
      findFolders(path)
        .then((list) => seq === asked.current && setFound(list))
        .catch(() => seq === asked.current && setFound([]))
    }, 200)
    return () => clearTimeout(timer)
  }, [query, cwd])

  const go = (path: string) => {
    setQuery('')
    setCwd(path)
  }
  const name = cwd ? folderName(cwd) : ''
  const canAdd = !!cwd && cwd.length > 1 && !adding

  const add = async () => {
    if (!cwd || !canAdd) return
    setAdding(true)
    const project = await session()?.addProject(cwd)
    setAdding(false)
    if (!project) return
    notify(`Added ${project.name || name}`)
    router.back()
  }

  const list = searching ? found : folders
  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen options={{ title: t('Add project') }} />
      <FlatList
        data={list ?? []}
        keyExtractor={(path) => path}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: 24 }}
        ListHeaderComponent={
          <View className="gap-1 pt-2">
            <SearchField value={query} onChange={setQuery} placeholder={t('Find a folder on the computer')} />
            {!searching && (
              <View className="mx-4 mb-2 flex-row items-center gap-2 px-1">
                <Pressable
                  onPress={() => cwd && go(parentOf(cwd))}
                  disabled={!cwd || cwd === '/'}
                  accessibilityRole="button"
                  accessibilityLabel={t('Up')}
                  className={`size-8 items-center justify-center rounded-full bg-secondary active:opacity-60 ${!cwd || cwd === '/' ? 'opacity-40' : ''}`}
                >
                  <Icon sf="arrow.up" md="arrow-upward" size={15} weight="semibold" />
                </Pressable>
                <Text className="flex-1 font-mono text-xs text-muted-foreground" numberOfLines={1} ellipsizeMode="head">
                  {cwd ?? ''}
                </Text>
              </View>
            )}
          </View>
        }
        renderItem={({ item, index }) => (
          <FolderRow
            path={item}
            first={index === 0}
            last={index === (list?.length ?? 0) - 1}
            showPath={searching}
            onPress={() => go(item)}
          />
        )}
        ListEmptyComponent={
          !searching && error ? (
            <Text className="px-8 pt-6 text-sm text-destructive">{error}</Text>
          ) : list === null ? (
            <View className="items-center pt-12">
              <WorkingMark size={24} />
            </View>
          ) : (
            <Text className="px-8 pt-6 text-center text-sm text-muted-foreground">
              {searching ? t('No matching folders') : t('No folders here')}
            </Text>
          )
        }
      />
      <View className="border-t border-border bg-grouped px-4 pt-3" style={{ paddingBottom: insets.bottom + 8 }}>
        <Pressable
          onPress={add}
          disabled={!canAdd}
          accessibilityRole="button"
          className={`h-[52px] flex-row items-center justify-center gap-2 rounded-full bg-primary active:opacity-80 ${canAdd || adding ? '' : 'opacity-40'}`}
        >
          {adding ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Icon sf="folder.badge.plus" md="create-new-folder" size={18} color="primary-foreground" />
          )}
          <Text className="shrink text-[17px] font-semibold text-primary-foreground" numberOfLines={1}>
            {tf('Add “{}”', name || '/')}
          </Text>
        </Pressable>
      </View>
    </View>
  )
}

/** A folder as a row of the card; a tap goes into it. */
function FolderRow({
  path,
  first,
  last,
  showPath,
  onPress,
}: {
  path: string
  first: boolean
  last: boolean
  showPath: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      className={`mx-4 flex-row items-center gap-3 bg-card pl-4 active:bg-accent ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : ''}`}
    >
      <Icon sf="folder.fill" md="folder" size={20} color="primary" />
      <View
        className={`min-h-[52px] flex-1 flex-row items-center gap-2 py-2 pr-4 ${last ? '' : 'border-b border-border'}`}
      >
        <View className="flex-1">
          <Text className="text-base text-foreground" numberOfLines={1}>
            {folderName(path)}
          </Text>
          {showPath && (
            <Text className="font-mono text-xs text-faint" numberOfLines={1} ellipsizeMode="head">
              {path}
            </Text>
          )}
        </View>
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />
      </View>
    </Pressable>
  )
}
