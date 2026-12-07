// Shared Notes read-only Markdown/text viewer on mobile:
// Reads full durable content on demand (`agent.board.read.request`), renders
// Markdown or monospace text cleanly, and supports Copy and confirm-gated
// removal of off-track items. Exports `BoardNoteReader` for inline use inside
// `CollabOverviewSheet` as well as the root `BoardPreviewModal`.

import * as Clipboard from 'expo-clipboard'
import { useEffect, useState } from 'react'
import { Alert, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { type BoardItem, providerFamily } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import {
  type BoardItemReadPayload,
  closeBoardPreview,
  deleteBoardItem,
  formatBytes,
  readBoardItem,
  useMobileOrch,
} from './store'

function boardKindLabel(kind: string): string {
  switch (kind) {
    case 'verdict':
      return t('Verdict')
    case 'file':
      return t('File')
    case 'diff':
      return t('Diff')
    default:
      return t('Memo')
  }
}

export function BoardNoteReader({
  boardId,
  item,
  onBack,
  onClose,
  onDeleted,
}: {
  boardId: string
  item: BoardItem
  /** Optional leading back button (used when embedded inside `CollabOverviewSheet`). */
  onBack?: () => void
  /** Optional trailing close button (used in standalone modal presentation). */
  onClose?: () => void
  onDeleted?: () => void
}) {
  useZh()
  const insets = useSafeAreaInsets()
  const providers = useApp((s) => s.providers)
  const boards = useApp((s) => s.boards)
  const [data, setData] = useState<BoardItemReadPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const liveItem = boards[boardId]?.items.find((it) => it.id === item.id) ?? item
  const liveRev = liveItem.updatedAt || liveItem.createdAt || ''
  const liveSize = liveItem.sizeBytes ?? 0

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void readBoardItem(boardId, item.id)
      .then((res) => {
        if (alive) setData(res)
      })
      .catch((err: unknown) => {
        if (alive) setError((err as Error).message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [boardId, item.id, liveRev, liveSize])

  const isMarkdown = liveItem.kind === 'note' || liveItem.kind === 'verdict' || liveItem.path.endsWith('.md')
  const family = liveItem.provider ? providerFamily(liveItem.provider, providers) : ''

  const confirmDelete = () => {
    if (deleting) return
    Alert.alert(t('Remove shared note'), liveItem.title, [
      { text: t('Cancel'), style: 'cancel' },
      {
        text: t('Remove'),
        style: 'destructive',
        onPress: () => {
          setDeleting(true)
          void deleteBoardItem(boardId, liveItem.id)
            .then((ok) => {
              if (ok) onDeleted?.()
            })
            .finally(() => setDeleting(false))
        },
      },
    ])
  }

  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
      <View className="flex-row items-center gap-2 border-b border-border px-4 py-3">
        {onBack && (
          <Pressable
            onPress={onBack}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Back')}
            className="size-8 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="chevron.left" md="chevron-left" size={16} color="foreground" />
          </Pressable>
        )}
        {family ? (
          <ProviderMark family={family} provider={liveItem.provider} size={16} />
        ) : (
          <Icon sf="doc.richtext" md="article" size={16} color="primary" />
        )}
        <View className="min-w-0 flex-1">
          <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
            {liveItem.title}
          </Text>
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {boardKindLabel(liveItem.kind)}
            {liveItem.model || liveItem.provider ? ` · ${liveItem.model || liveItem.provider}` : ''}
            {data ? ` · ${formatBytes(data.sizeBytes)}` : ''}
          </Text>
        </View>
        {!!data?.content && !data.isBinary && (
          <Pressable
            onPress={() => void Clipboard.setStringAsync(data.content).then(() => notify(t('Copied')))}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Copy')}
            className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="doc.on.doc" md="content-copy" size={15} color="foreground" />
          </Pressable>
        )}
        {onClose && (
          <Pressable
            onPress={onClose}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="xmark" md="close" size={15} color="foreground" />
          </Pressable>
        )}
      </View>

      {loading ? (
        <View className="flex-1 items-center justify-center">
          <WorkingMark size={24} />
        </View>
      ) : error ? (
        <View className="flex-1 items-center justify-center px-6">
          <Text className="text-center text-sm text-destructive">{error}</Text>
        </View>
      ) : data?.isBinary ? (
        <View className="flex-1 items-center justify-center gap-2 px-6">
          <Icon sf="doc.fill" md="insert-drive-file" size={28} color="muted-foreground" />
          <Text className="text-center text-sm text-muted-foreground">
            {t('Binary file cannot be previewed inline')}
          </Text>
        </View>
      ) : (
        <ScrollView className="flex-1" contentContainerClassName="gap-3 px-4 py-4">
          {data?.truncated && (
            <View className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2">
              <Text className="text-xs text-warning">{t('Preview truncated')}</Text>
            </View>
          )}
          {data?.content ? (
            isMarkdown ? (
              <Markdown text={data.content} />
            ) : (
              <ScrollView horizontal showsHorizontalScrollIndicator>
                <Text selectable className="font-mono text-xs leading-[18px] text-foreground">
                  {data.content}
                </Text>
              </ScrollView>
            )
          ) : (
            <Text className="text-sm text-muted-foreground">{t('Empty file')}</Text>
          )}
        </ScrollView>
      )}

      <View className="flex-row items-center justify-between border-t border-border px-4 pt-3">
        <Pressable
          onPress={confirmDelete}
          disabled={deleting}
          className={`flex-row items-center gap-1.5 rounded-full bg-destructive/12 px-3.5 py-2 ${
            deleting ? 'opacity-40' : 'active:opacity-75'
          }`}
        >
          <Icon sf="trash" md="delete-outline" size={13} color="destructive" />
          <Text className="text-[13px] font-medium text-destructive">{t('Remove')}</Text>
        </Pressable>
        {!!data?.content && !data.isBinary && (
          <Pressable
            onPress={() => void Clipboard.setStringAsync(data.content).then(() => notify(t('Copied')))}
            className="flex-row items-center gap-1.5 rounded-full bg-secondary px-4 py-2 active:opacity-75"
          >
            <Icon sf="doc.on.doc" md="content-copy" size={13} color="foreground" />
            <Text className="text-[13px] font-medium text-foreground">{t('Copy')}</Text>
          </Pressable>
        )}
      </View>
    </View>
  )
}

export function BoardPreviewModal() {
  const preview = useMobileOrch((s) => s.boardPreview)
  const insets = useSafeAreaInsets()
  if (!preview) return null
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={closeBoardPreview}>
      {/* iOS shows it as a page sheet, below the status bar; an Android modal is edge to edge, so its header
          steps down from under the status bar's icons. */}
      <View className="flex-1 bg-background" style={{ paddingTop: Platform.OS === 'android' ? insets.top : 0 }}>
        <BoardNoteReader boardId={preview.boardId} item={preview.item} onClose={closeBoardPreview} />
      </View>
    </Modal>
  )
}
