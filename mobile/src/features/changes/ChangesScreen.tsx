// A workspace's uncommitted changes: how many files and lines, then each
// file (its letter, name, folder and lines added and removed), pushing its
// diff. Reviewing, committing and pushing are the computer's.

import * as Clipboard from 'expo-clipboard'
import { router, Stack } from 'expo-router'
import { useState } from 'react'
import { FlatList, Pressable, RefreshControl, Text, View } from 'react-native'
import { Icon } from '@/components/Icon'
import { RowMenu, rowLongPress } from '@/components/RowMenu'
import { notify } from '@/lib/notice'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { badgeOf, type DiffFile, splitPath, totals } from './diff'
import { MONO, summaryOf } from './DiffView'
import { HeaderButton, Note, useRefreshColors } from './parts'
import { reloadChanges, useWorkspaceChanges } from './store'
import { WorkingMark } from '@/components/WorkingMark'

export default function ChangesScreen({ workspaceId }: { workspaceId: string }) {
  useZh()
  const workspace = useApp((s) => s.workspaces[workspaceId])
  const loaded = useApp((s) => s.loaded)
  const cwd = workspace?.directory
  const changes = useWorkspaceChanges(cwd)
  const [refreshing, setRefreshing] = useState(false)
  const refreshColors = useRefreshColors()
  const { additions, deletions } = totals(changes.files)

  const browse = () => router.push({ pathname: '/files/[workspaceId]', params: { workspaceId, dir: '.' } })

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: t('Changes'),
          headerRight: () => <HeaderButton sf="folder" md="folder-open" label={t('Browse files')} onPress={browse} />,
        }}
      />
      <FlatList
        data={changes.files}
        keyExtractor={(f) => f.path}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="pb-12"
        refreshControl={
          cwd ? (
            <RefreshControl
              {...refreshColors}
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true)
                reloadChanges(cwd)
                setTimeout(() => setRefreshing(false), 600)
              }}
            />
          ) : undefined
        }
        ListHeaderComponent={
          changes.files.length ? (
            <View className="px-6 pt-4 pb-2">
              <Text className="text-sm text-muted-foreground">
                {summaryOf(changes.files.length, additions, deletions)}
              </Text>
              {changes.tooLarge && (
                <Text className="pt-1 text-xs text-warning">{t('Too many changed files: some are not listed')}</Text>
              )}
              {!!changes.error && <Text className="pt-1 text-xs text-destructive">{changes.error}</Text>}
            </View>
          ) : undefined
        }
        renderItem={({ item, index }) => (
          <FileRow
            file={item}
            first={index === 0}
            last={index === changes.files.length - 1}
            onPress={() => router.push({ pathname: '/diff', params: { workspaceId, path: item.path } })}
          />
        )}
        ListEmptyComponent={
          !workspace && loaded ? (
            <Note icon={{ sf: 'questionmark.folder', md: 'folder-off' }} text={t('This workspace is gone')} />
          ) : changes.error ? (
            <Note
              icon={{ sf: 'exclamationmark.circle', md: 'error-outline' }}
              text={changes.error}
              tone="destructive"
            />
          ) : !changes.loaded ? (
            <View className="items-center pt-24">
              <WorkingMark size={24} />
            </View>
          ) : (
            <Note icon={{ sf: 'checkmark.circle', md: 'check-circle-outline' }} text={t('No uncommitted changes')} />
          )
        }
      />
    </View>
  )
}

function FileRow({
  file,
  first,
  last,
  onPress,
}: {
  file: DiffFile
  first: boolean
  last: boolean
  onPress: () => void
}) {
  const { name, dir } = splitPath(file.path)
  const badge = badgeOf(file)
  const tone = badge === 'A' ? 'text-success' : badge === 'D' ? 'text-destructive' : 'text-warning'
  return (
    <RowMenu
      items={[
        { label: t('Copy path'), run: () => void Clipboard.setStringAsync(file.path).then(() => notify('Copied')) },
      ]}
    >
      <Pressable
        onPress={onPress}
        onLongPress={rowLongPress}
        className={`mx-4 flex-row items-center gap-3 bg-card px-4 py-2.5 active:bg-accent ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : 'border-b border-border'}`}
      >
        <Badge letter={badge} className={tone} />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-base text-foreground" numberOfLines={1}>
            {name}
          </Text>
          {!!dir && (
            <Text className="text-xs text-faint" numberOfLines={1} ellipsizeMode="head">
              {file.oldPath && file.oldPath !== file.path ? `${file.oldPath} →` : dir}
            </Text>
          )}
        </View>
        <View className="flex-row gap-1.5">
          {file.additions > 0 && (
            <Text style={{ fontFamily: MONO }} className="text-xs text-success">
              +{file.additions}
            </Text>
          )}
          {file.deletions > 0 && (
            <Text style={{ fontFamily: MONO }} className="text-xs text-destructive">
              −{file.deletions}
            </Text>
          )}
        </View>
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
      </Pressable>
    </RowMenu>
  )
}

function Badge({ letter, className }: { letter: string; className: string }) {
  return (
    <View className="h-6 w-6 items-center justify-center rounded-md bg-secondary">
      <Text style={{ fontFamily: MONO }} className={`text-xs font-semibold ${className}`}>
        {letter}
      </Text>
    </View>
  )
}
