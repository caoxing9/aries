// Shared Notes item reader & off-track editor modal on mobile:
// Reads full durable content on demand (`agent.board.read.request`), renders
// Markdown or monospace text cleanly, and supports inline edit/save, delete,
// copy, and verifying with another model.

import * as Clipboard from 'expo-clipboard'
import { useEffect, useRef, useState } from 'react'
import { Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { providerFamily } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { useColors } from '@/lib/theme'
import {
  type BoardItemReadPayload,
  closeBoardPreview,
  deleteBoardItem,
  formatBytes,
  openAskFromBoardItem,
  readBoardItem,
  updateBoardItem,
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

export function BoardPreviewModal() {
  useZh()
  const c = useColors()
  const preview = useMobileOrch((s) => s.boardPreview)
  const providers = useApp((s) => s.providers)
  const boards = useApp((s) => s.boards)
  const hasParentAgent = useApp((s) => (preview ? !!s.agents[preview.boardId] : false))
  const insets = useSafeAreaInsets()
  const [data, setData] = useState<BoardItemReadPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftContent, setDraftContent] = useState('')
  const [loadedRev, setLoadedRev] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const previewBoardId = preview?.boardId
  const previewItemId = preview?.item.id
  const liveItem = preview
    ? (boards[preview.boardId]?.items.find((it) => it.id === preview.item.id) ?? preview.item)
    : undefined
  const liveRev = liveItem?.updatedAt || liveItem?.createdAt || ''
  const liveSize = liveItem?.sizeBytes ?? 0
  const prevItemKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!previewBoardId || !previewItemId) {
      prevItemKeyRef.current = null
      setData(null)
      setError(null)
      setLoading(false)
      setEditing(false)
      setLoadedRev('')
      return
    }
    const itemKey = `${previewBoardId}:${previewItemId}`
    const switchedItem = prevItemKeyRef.current !== itemKey
    prevItemKeyRef.current = itemKey
    // Keep the user's unsaved draft while editing the same item; stale conflict is checked on Save.
    if (!switchedItem && editing) return
    let alive = true
    if (switchedItem) {
      setLoading(true)
      setEditing(false)
    }
    setError(null)
    void readBoardItem(previewBoardId, previewItemId)
      .then((res) => {
        if (alive) {
          setData(res)
          setDraftContent(res.content)
          setLoadedRev(res.item.updatedAt || res.item.createdAt || liveRev)
        }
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
  }, [previewBoardId, previewItemId, liveRev, liveSize, editing])

  if (!preview || !liveItem) return null
  const isMarkdown = liveItem.kind === 'note' || liveItem.kind === 'verdict' || liveItem.path.endsWith('.md')
  const family = liveItem.provider ? providerFamily(liveItem.provider, providers) : ''
  const canEdit = !loading && !error && !!data && !data.isBinary && !data.truncated

  const startEdit = () => {
    setDraftTitle(liveItem.title)
    setDraftContent(data?.content ?? '')
    setEditing(true)
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    try {
      const updated = await updateBoardItem(preview.boardId, liveItem.id, {
        title: draftTitle.trim() || liveItem.title,
        content: draftContent,
        expectedUpdatedAt: loadedRev || undefined,
      })
      if (updated) {
        setData((prev) =>
          prev
            ? { ...prev, item: updated, content: draftContent, sizeBytes: updated.sizeBytes ?? prev.sizeBytes }
            : prev,
        )
        setLoadedRev(updated.updatedAt || updated.createdAt || '')
        setEditing(false)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      await deleteBoardItem(preview.boardId, liveItem.id)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={closeBoardPreview}>
      <View className="flex-1 bg-background" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
        <View className="flex-row items-center gap-2 border-b border-border px-4 py-3">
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
          {!editing && !!data?.content && !data.isBinary && (
            <Pressable
              onPress={() => void Clipboard.setStringAsync(data.content).then(() => notify(t('Copied')))}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('Copy')}
              className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
            >
              <Icon sf="doc.on.doc" md="content-copy" size={16} color="foreground" />
            </Pressable>
          )}
          <Pressable
            onPress={closeBoardPreview}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
            className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="xmark" md="close" size={16} color="foreground" />
          </Pressable>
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
        ) : editing ? (
          <ScrollView
            className="flex-1"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="gap-3 px-4 py-4"
          >
            <View className="rounded-xl border border-primary/25 bg-primary/10 px-3 py-2">
              <Text className="text-xs text-muted-foreground">
                {t('Saving updates this note on disk immediately so future workers read your corrected version.')}
              </Text>
            </View>
            <TextInput
              value={draftTitle}
              onChangeText={setDraftTitle}
              placeholder={t('Title')}
              placeholderTextColor={c['muted-foreground']}
              className="h-11 rounded-xl bg-secondary px-3.5 text-sm font-medium text-foreground"
            />
            <TextInput
              value={draftContent}
              onChangeText={setDraftContent}
              multiline
              textAlignVertical="top"
              className="min-h-[260px] rounded-xl bg-secondary px-3.5 py-3 font-mono text-[13px] leading-5 text-foreground"
            />
          </ScrollView>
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

        {/* Footer actions */}
        <View className="flex-row flex-wrap items-center justify-end gap-2 border-t border-border px-4 pt-3">
          {editing ? (
            <>
              <Pressable
                onPress={() => setEditing(false)}
                disabled={saving}
                className="rounded-full bg-secondary px-4 py-2 active:opacity-75"
              >
                <Text className="text-[13px] font-medium text-foreground">{t('Cancel')}</Text>
              </Pressable>
              <Pressable
                onPress={() => void handleSave()}
                disabled={saving}
                className={`rounded-full bg-primary px-4 py-2 ${saving ? 'opacity-40' : 'active:opacity-75'}`}
              >
                <Text className="text-[13px] font-semibold text-primary-foreground">{t('Save changes')}</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                onPress={() => void handleDelete()}
                disabled={deleting}
                className="mr-auto rounded-full bg-destructive/12 px-3.5 py-2 active:opacity-75"
              >
                <Text className="text-[13px] font-medium text-destructive">{t('Remove')}</Text>
              </Pressable>
              {hasParentAgent && !data?.isBinary && (
                <Pressable
                  onPress={() => openAskFromBoardItem(preview.boardId, liveItem)}
                  className="rounded-full bg-secondary px-3.5 py-2 active:opacity-75"
                >
                  <Text className="text-[13px] font-medium text-foreground">{t('Verify with another model')}</Text>
                </Pressable>
              )}
              {canEdit && (
                <Pressable onPress={startEdit} className="rounded-full bg-primary px-4 py-2 active:opacity-75">
                  <Text className="text-[13px] font-semibold text-primary-foreground">{t('Edit')}</Text>
                </Pressable>
              )}
            </>
          )}
        </View>
      </View>
    </Modal>
  )
}
