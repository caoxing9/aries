// Shared Collaboration Board item reader modal on mobile: reads full durable
// content on demand (`agent.board.read.request`), renders Markdown or monospace
// text cleanly, and offers 1-tap copy.

import * as Clipboard from 'expo-clipboard'
import { useEffect, useState } from 'react'
import { Modal, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { providerFamily } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { type BoardItemReadPayload, closeBoardPreview, formatBytes, readBoardItem, useMobileOrch } from './store'

export function BoardPreviewModal() {
  useZh()
  const preview = useMobileOrch((s) => s.boardPreview)
  const providers = useApp((s) => s.providers)
  const insets = useSafeAreaInsets()
  const [data, setData] = useState<BoardItemReadPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!preview) {
      setData(null)
      setError(null)
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void readBoardItem(preview.boardId, preview.item.id)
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
  }, [preview])

  if (!preview) return null
  const { item } = preview
  const isMarkdown = item.kind === 'note' || item.kind === 'verdict' || item.path.endsWith('.md')
  const family = item.provider ? providerFamily(item.provider, providers) : ''

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={closeBoardPreview}>
      <View className="flex-1 bg-background" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
        <View className="flex-row items-center gap-2 border-b border-border px-4 py-3">
          {family ? (
            <ProviderMark family={family} size={16} />
          ) : (
            <Icon sf="doc.richtext" md="article" size={16} color="primary" />
          )}
          <View className="min-w-0 flex-1">
            <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
              {item.title}
            </Text>
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {item.kind}
              {item.model || item.provider ? ` · ${item.model || item.provider}` : ''}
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
      </View>
    </Modal>
  )
}
