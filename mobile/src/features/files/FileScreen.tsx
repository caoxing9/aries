// A file of a workspace, shown as what it is: text in monospace (its first
// 200 KB), Markdown as the document it writes, a picture drawn, a PDF, a
// video or a sound in a web view from a copy fetched whole; anything else
// by its name. Its download (into Files › Aries) and its share sheet are
// in the header.

import { Image } from 'expo-image'
import type { File } from 'expo-file-system'
import { Stack } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, FlatList, Platform, Pressable, ScrollView, Text, View } from 'react-native'
import { WebView } from 'react-native-webview'
import { fileSize } from '@aries/core/conversation'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { useActive, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { MONO } from '@/features/changes/DiffView'
import { HeaderButton, TwoLineTitle } from '@/features/changes/parts'
import { dirOf, fetchBytes, kindOf, nameOf, readText } from './api'
import { cacheCopy, download, share } from './save'
import { WorkingMark } from '@/components/WorkingMark'

/** Text shown at most: a longer file shows its start (it downloads whole). */
const SHOWN_BYTES = 200_000
/** The largest file previewed; a larger one downloads. */
const PREVIEW_MAX_BYTES = 64 * 1024 * 1024
/** Text is drawn in pieces of about this many characters, each a text of its own. */
const PIECE = 16_000

type State =
  | { kind: 'loading'; received?: number; size?: number }
  | { kind: 'text'; text: string; cut: boolean; markdown: boolean }
  | { kind: 'image' | 'page'; file: File }
  | { kind: 'none'; why: string; error?: boolean }

/** The text in pieces at line ends, each about `PIECE` long. */
function pieces(text: string): string[] {
  const out: string[] = []
  let at = 0
  while (at < text.length) {
    let end = Math.min(text.length, at + PIECE)
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end)
      if (nl > at) end = nl
    }
    out.push(text.slice(at, end))
    at = end < text.length && text[end] === '\n' ? end + 1 : end
  }
  return out
}

/** The first `max` bytes' worth of `text` (UTF-8). */
function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length * 3 <= max) return { text, cut: false }
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? 4 : c >= 0xdc00 && c < 0xe000 ? 0 : 3
    if (bytes > max) return { text: text.slice(0, i), cut: true }
  }
  return { text, cut: false }
}

/**
 * A workspace's file (`workspaceId`, `path` within it), or a conversation's artifact anywhere on the computer
 * (`artifactOf` the conversation, `dir` its folder, `path` its name).
 */
export default function FileScreen({
  workspaceId,
  path,
  size,
  dir,
  artifactOf,
}: {
  workspaceId?: string
  path: string
  size?: number
  dir?: string
  artifactOf?: string
}) {
  useZh()
  const workspaceDir = useApp((s) => (workspaceId ? s.workspaces[workspaceId]?.directory : undefined))
  const cwd = artifactOf ? dir : workspaceDir
  const by = artifactOf
  const open = useApp((s) => s.conn.status === 'open')
  const host = useActive((a) => a.session)
  const kind = kindOf(path)
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!cwd || !open || !host) return
    let live = true
    const controller = new AbortController()
    setState({ kind: 'loading' })
    let lastProgressAt = 0
    let lastPct = -1
    const onProgress = (received: number, total?: number) => {
      if (!live) return
      const now = Date.now()
      const pct = total && total > 0 ? Math.floor((received / total) * 100) : -1
      const done = total !== undefined && received >= total
      const elapsed = now - lastProgressAt
      if (lastProgressAt > 0 && !done && elapsed < 100 && (pct < 0 || pct - lastPct < 1 || elapsed < 32)) return
      lastProgressAt = now
      if (pct >= 0) lastPct = pct
      setState({ kind: 'loading', received, size: total })
    }
    const show = async (): Promise<State | null> => {
      if (kind === 'text' || kind === 'markdown') {
        const f = await readText(cwd, path, by)
        if (f.text === null) return { kind: 'none', why: t("This file can't be shown here") }
        const shown = cut(f.text, SHOWN_BYTES)
        return {
          kind: 'text',
          text: shown.text,
          cut: shown.cut || f.size > f.text.length * 3,
          markdown: kind === 'markdown',
        }
      }
      if (size !== undefined && size > PREVIEW_MAX_BYTES) return { kind: 'none', why: t('Too large to preview here') }
      // Android's web view draws no PDF (it would show a blank page): it says so, by Download and Share.
      if (Platform.OS === 'android' && path.toLowerCase().endsWith('.pdf'))
        return { kind: 'none', why: t("This file can't be shown here") }
      const bytes = await fetchBytes(cwd, path, onProgress, by, controller.signal)
      if (!live) return null
      const file = await cacheCopy(cwd, path, bytes)
      if (!live) return null
      return { kind: kind === 'page' ? 'page' : 'image', file }
    }
    show().then(
      (s) => {
        if (live && s) setState(s)
      },
      (e: Error) => {
        if (live) setState({ kind: 'none', why: e.message, error: true })
      },
    )
    return () => {
      live = false
      controller.abort()
    }
  }, [cwd, path, kind, size, open, host, attempt, by])

  const kept = state.kind === 'image' || state.kind === 'page' ? state.file : undefined
  const save = async () => {
    if (!cwd || busy) return
    setBusy(true)
    await download(cwd, path, by)
    setBusy(false)
  }
  const name = nameOf(path)

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          title: name,
          headerTitle: () => <TwoLineTitle title={name} subtitle={artifactOf ? dir : dirOf(path)} />,
          headerRight: () => (
            <View className="flex-row items-center gap-2">
              <HeaderButton
                sf="square.and.arrow.up"
                md="share"
                label={t('Share')}
                disabled={!cwd}
                onPress={() => cwd && void share(cwd, path, kept, by)}
              />
              {busy ? (
                <ActivityIndicator />
              ) : (
                <HeaderButton
                  sf="arrow.down.circle"
                  md="download"
                  label={t('Download')}
                  disabled={!cwd}
                  onPress={() => void save()}
                />
              )}
            </View>
          ),
        }}
      />
      <Body state={state} onDownload={() => void save()} onRetry={() => setAttempt((n) => n + 1)} busy={busy} />
    </View>
  )
}

function Body({
  state,
  onDownload,
  onRetry,
  busy,
}: {
  state: State
  onDownload: () => void
  onRetry: () => void
  busy: boolean
}) {
  const parts = useMemo(() => (state.kind === 'text' && !state.markdown ? pieces(state.text) : []), [state])
  switch (state.kind) {
    case 'loading':
      return (
        <View className="flex-1 items-center justify-center gap-3 pb-24">
          <WorkingMark size={24} />
          {!!state.received && (
            <Text className="text-xs text-muted-foreground">
              {state.size ? `${fileSize(state.received)} / ${fileSize(state.size)}` : fileSize(state.received)}
            </Text>
          )}
        </View>
      )
    case 'none':
      return (
        <View className="flex-1 items-center justify-center gap-3 px-8 pb-24">
          <Icon
            sf={state.error ? 'exclamationmark.circle' : 'doc'}
            md={state.error ? 'error-outline' : 'insert-drive-file'}
            size={40}
            color="faint"
          />
          <Text className="text-center text-base text-muted-foreground">{state.why}</Text>
          <View className="flex-row gap-3 pt-2">
            {state.error && (
              <Pressable onPress={onRetry} className="rounded-full bg-secondary px-5 py-2.5 active:opacity-70">
                <Text className="text-base font-medium text-foreground">{t('Try again')}</Text>
              </Pressable>
            )}
            <Pressable
              onPress={onDownload}
              disabled={busy}
              className="flex-row items-center gap-2 rounded-full bg-primary px-5 py-2.5 active:opacity-80"
            >
              <Icon sf="arrow.down.circle" md="download" size={16} color="primary-foreground" />
              <Text className="text-base font-medium text-primary-foreground">{t('Download')}</Text>
            </Pressable>
          </View>
        </View>
      )
    case 'image':
      return (
        <ScrollView
          className="flex-1"
          contentContainerClassName="flex-1"
          maximumZoomScale={5}
          minimumZoomScale={1}
          centerContent
        >
          <Image source={{ uri: state.file.uri }} contentFit="contain" style={{ flex: 1 }} />
        </ScrollView>
      )
    case 'page':
      return (
        <WebView
          source={{ uri: state.file.uri }}
          originWhitelist={['*']}
          allowFileAccess
          allowingReadAccessToURL={state.file.parentDirectory.uri}
          allowsInlineMediaPlayback
          javaScriptEnabled={false}
          incognito
          style={{ flex: 1, backgroundColor: 'transparent' }}
          renderError={() => (
            <View className="flex-1 items-center justify-center px-8">
              <Text className="text-center text-base text-muted-foreground">{t("This file can't be shown here")}</Text>
            </View>
          )}
        />
      )
    case 'text': {
      const tail = state.cut ? (
        <Text className="px-4 pt-3 pb-10 text-sm text-muted-foreground">
          {t('The rest of the file is in its download')}
        </Text>
      ) : undefined
      if (state.markdown) {
        return (
          <ScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="p-4 pb-12"
          >
            <Markdown text={state.text} />
            {tail}
          </ScrollView>
        )
      }
      if (!state.text) {
        return (
          <View className="flex-1 items-center justify-center pb-24">
            <Text className="text-base text-muted-foreground">{t('This file is empty')}</Text>
          </View>
        )
      }
      return (
        <FlatList
          data={parts}
          keyExtractor={(_, i) => String(i)}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-4 pt-3 pb-4"
          initialNumToRender={2}
          renderItem={({ item }) => (
            <Text selectable style={{ fontFamily: MONO, fontSize: 13, lineHeight: 19 }} className="text-foreground">
              {item.replace(/\t/g, '    ')}
            </Text>
          )}
          ListFooterComponent={tail}
        />
      )
    }
  }
}
