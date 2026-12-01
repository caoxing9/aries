// The message box at a conversation's foot: what it carries (pictures,
// files), `/` commands and `@` paths as they are typed, the agent's model,
// how a message goes while the agent works, and send / stop. Over it, the
// messages queued for the turn's end.

import * as Clipboard from 'expo-clipboard'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import * as Haptics from 'expo-haptics'
import { Image } from 'expo-image'
import * as ImagePicker from 'expo-image-picker'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { applyPick, filterCommands, relativeTo, triggerAt } from '@sophon/core/conversation'
import { type Agent, isRunning } from '@sophon/core/model'
import { modelLabel, modesOf, thinkingOptions } from '@sophon/core/models'
import { Icon } from '@/components/Icon'
import { session, useApp } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { choose } from './Rows'
import {
  addFile,
  addImage,
  editQueued,
  loadCommands,
  removeAttachment,
  removeFromQueue,
  sendFromComposer,
  type SendBehavior,
  setDraft,
  setSendNextAs,
  steerNow,
  stopBackground,
  suggestFiles,
  useChat,
} from './store'

const NO_LIST: never[] = []

/** Pictures from the library or the camera, as the service takes them (base64). */
async function pickImages(key: string, camera: boolean): Promise<void> {
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], base64: true, quality: 0.8, allowsMultipleSelection: !camera, selectionLimit: 10 }
  if (camera) {
    const permission = await ImagePicker.requestCameraPermissionsAsync()
    if (!permission.granted) return
  }
  const result = camera ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options)
  if (result.canceled) return
  for (const asset of result.assets) {
    if (!asset.base64) continue
    const mime = asset.mimeType ?? 'image/jpeg'
    addImage(key, { name: asset.fileName ?? `image.${mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'jpg'}`, mime, data: asset.base64, uri: asset.uri })
  }
}

/** Files from the Files app, uploaded to the computer. */
async function pickFiles(key: string): Promise<void> {
  const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true })
  if (result.canceled) return
  for (const asset of result.assets.slice(0, 10)) {
    try {
      const bytes = new Uint8Array(await new File(asset.uri).arrayBuffer())
      void addFile(key, { name: asset.name, mime: asset.mimeType ?? 'application/octet-stream', bytes })
    } catch (error) {
      notify(tf('Could not upload “{}”: {}', asset.name, (error as Error).message), 'error')
    }
  }
}

/** A picture on the clipboard as an attachment, else its text where the caret is. */
async function paste(key: string, insert: (text: string) => void): Promise<void> {
  if (await Clipboard.hasImageAsync()) {
    const image = await Clipboard.getImageAsync({ format: 'png' })
    if (image?.data) {
      const data = image.data.replace(/^data:[^,]*,/, '')
      addImage(key, { name: 'image.png', mime: 'image/png', data, uri: image.data })
      return
    }
  }
  const text = await Clipboard.getStringAsync()
  if (text) insert(text)
}

export function Chips({ chatKey }: { chatKey: string }) {
  const list = useChat((s) => s.attachments[chatKey] ?? NO_LIST)
  if (!list.length) return null
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2 px-1 pb-1">
      {list.map((a) => (
        <View key={a.id} className="flex-row items-center gap-1.5 rounded-xl border border-border bg-secondary py-1 pr-1 pl-1">
          {a.kind === 'image' ? (
            <Image source={{ uri: a.uri }} style={{ width: 32, height: 32, borderRadius: 8 }} contentFit="cover" />
          ) : a.status === 'uploading' ? (
            <ActivityIndicator size="small" />
          ) : (
            <Icon sf={a.status === 'failed' ? 'exclamationmark.triangle' : 'doc'} md={a.status === 'failed' ? 'error-outline' : 'description'} size={16} color={a.status === 'failed' ? 'destructive' : 'muted-foreground'} />
          )}
          {a.kind === 'file' && (
            <Text className="max-w-[140px] text-xs text-foreground" numberOfLines={1}>
              {a.name}
            </Text>
          )}
          <Pressable onPress={() => removeAttachment(chatKey, a.id)} hitSlop={8} className="size-6 items-center justify-center">
            <Icon sf="xmark.circle.fill" md="cancel" size={16} color="faint" />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  )
}

/** The messages queued for the turn's end, each to edit, steer now or take back. */
function Queue({ agent }: { agent: Agent }) {
  const queue = useChat((s) => s.queues[agent.id] ?? NO_LIST)
  if (!queue.length) return null
  return (
    <View className="mx-3 mb-2 rounded-2xl border border-border bg-card px-3 pt-2 pb-1">
      <View className="flex-row items-center gap-1.5 pb-1">
        <Icon sf="clock.arrow.circlepath" md="history" size={12} color="faint" />
        <Text className="text-xs text-faint">{queue.length === 1 ? t('Queued · sent when this turn ends') : tf('Queued · {}, sent one by one as each turn ends', queue.length)}</Text>
      </View>
      {queue.map((q) => (
        <View key={q.id} className="min-h-9 flex-row items-center gap-1">
          <Text className="flex-1 text-sm text-muted-foreground" numberOfLines={1}>
            {q.text || (q.images.length ? `[${q.images[0].name}]` : '')}
          </Text>
          <Pressable hitSlop={6} onPress={() => editQueued(agent.id, q.id)} className="size-8 items-center justify-center">
            <Icon sf="pencil" md="edit" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable hitSlop={6} onPress={() => steerNow(agent, q.id)} className="size-8 items-center justify-center">
            <Icon sf="arrow.up" md="arrow-upward" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable hitSlop={6} onPress={() => removeFromQueue(agent.id, q.id)} className="size-8 items-center justify-center">
            <Icon sf="xmark" md="close" size={14} color="muted-foreground" />
          </Pressable>
        </View>
      ))}
    </View>
  )
}

/** "+": a picture from the library or the camera, files, or what is on the clipboard, into composer `chatKey`. */
export function AttachButton({ chatKey, onText }: { chatKey: string; onText: (text: string) => void }) {
  const plus = () =>
    choose(undefined, [
      { label: t('Photo Library'), run: () => void pickImages(chatKey, false) },
      { label: t('Take Photo'), run: () => void pickImages(chatKey, true) },
      { label: t('Choose Files'), run: () => void pickFiles(chatKey) },
      { label: t('Paste'), run: () => void paste(chatKey, onText) },
    ])
  return (
    <Pressable onPress={plus} hitSlop={6} accessibilityLabel={t('Attach')} className="size-8 items-center justify-center rounded-full active:bg-accent">
      <Icon sf="plus" md="add" size={18} color="muted-foreground" />
    </Pressable>
  )
}

const BEHAVIORS: [SendBehavior, string, string][] = [
  ['steer', 'Steer', 'Into this turn, now'],
  ['interrupt', 'Interrupt', 'Stop this turn and send'],
  ['queue', 'Queue', 'After this turn ends'],
]

const NO_WORK: never[] = []

/**
 * What the agent has going besides the turn, as small marks in the
 * composer's row (as the Mac app has them under its composer), not a line
 * of its own over it: its sub-agents (how many run) and its background
 * work (how many); tapped, the list: a sub-agent opens, background work
 * can be stopped.
 */
function WorkMarks({ agent }: { agent: Agent }) {
  const subs = useChat((s) => s.subagents[agent.id] ?? NO_WORK)
  const background = useChat((s) => s.background[agent.id] ?? NO_WORK)
  const working = subs.filter((s) => s.status === 'running').length
  return (
    <>
      {subs.length > 0 && (
        <Pressable
          accessibilityLabel={working ? tf('Sub-agents · {} working', working) : tf('Sub-agents · {}', subs.length)}
          onPress={() =>
            choose(
              t('Sub-agents'),
              subs.map((s) => ({ label: s.title || s.subtitle || s.id, run: () => router.push({ pathname: '/subagent', params: { parentId: agent.id, id: s.id } }) })),
            )
          }
          className="h-8 flex-row items-center gap-1 rounded-full px-2 active:bg-accent"
        >
          <Icon sf="person.2" md="smart-toy" size={13} color="muted-foreground" />
          <Text className="font-mono text-xs text-muted-foreground">{working ? `${working}/${subs.length}` : subs.length}</Text>
        </Pressable>
      )}
      {background.length > 0 && (
        <Pressable
          accessibilityLabel={tf('{} background tasks', background.length)}
          onPress={() =>
            choose(
              t('Background task'),
              background.map((b) => ({
                label: b.label || t('Background task'),
                run: () =>
                  b.stopToken &&
                  choose(b.label || t('Background task'), [{ label: t('Stop'), destructive: true, run: () => stopBackground(agent.id, b.id, b.stopToken!) }]),
              })),
            )
          }
          className="h-8 flex-row items-center gap-1 rounded-full px-2 active:bg-accent"
        >
          <Icon sf="terminal" md="terminal" size={13} color="muted-foreground" />
          <Text className="font-mono text-xs text-muted-foreground">{background.length}</Text>
        </Pressable>
      )}
    </>
  )
}

export function Composer({ agent, bottom }: { agent: Agent; bottom: number }) {
  const key = agent.id
  const text = useChat((s) => s.drafts[key] ?? '')
  const attached = useChat((s) => (s.attachments[key] ?? NO_LIST).length)
  const commands = useChat((s) => s.commands[key])
  const suggestions = useChat((s) => s.suggestions)
  const provider = useApp((s) => s.providers.find((p) => p.id === agent.provider))
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const [caret, setCaret] = useState(0)
  const running = isRunning(agent)
  const trigger = triggerAt(text, caret)

  useEffect(() => {
    if (trigger?.kind === 'slash') loadCommands(key)
    if (trigger?.kind === 'mention' && cwd) suggestFiles(cwd, trigger.query)
  }, [trigger?.kind, trigger?.query, key, cwd])

  const picks = useMemo(() => {
    if (trigger?.kind === 'slash' && Array.isArray(commands)) return filterCommands(commands, trigger.query, 8).map((c) => ({ id: c.name, label: `/${c.name}`, detail: c.description }))
    if (trigger?.kind === 'mention' && suggestions)
      return suggestions.entries.slice(0, 8).map((s) => ({ id: relativeTo(s.path, cwd), label: relativeTo(s.path, cwd) + (s.directory ? '/' : ''), detail: '' }))
    return []
  }, [trigger?.kind, trigger?.query, commands, suggestions, cwd])

  const insert = (words: string) => setDraft(key, text.slice(0, caret) + words + text.slice(caret))
  const send = () => {
    if (sendFromComposer(agent, text)) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  }
  const sendAs = () =>
    choose(
      t('Send as'),
      BEHAVIORS.map(([b, label, detail]) => ({
        label: `${t(label)} · ${t(detail)}`,
        run: () => {
          setSendNextAs(b)
          send()
        },
      })),
    )

  const thinking = thinkingOptions(provider, agent.model).find((o) => o.id === agent.thinkingId)?.label
  const mode = modesOf(agent, provider).find((m) => m.id === agent.modeId)?.label
  const chip = [modelLabel(provider, agent.model), thinking, mode].filter(Boolean).join(' · ')
  const canSend = !!text.trim() || attached > 0

  return (
    <View style={{ paddingBottom: bottom }}>
      <Queue agent={agent} />
      {picks.length > 0 && (
        <View className="mx-3 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
          {picks.map((p, i) => (
            <Pressable
              key={p.id}
              onPress={() => {
                if (!trigger) return
                const next = applyPick(text, trigger, p.id)
                setDraft(key, next.text)
                setCaret(next.caret)
              }}
              className={`gap-0.5 px-3 py-2 active:bg-accent ${i ? 'border-t border-border' : ''}`}
            >
              <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
                {p.label}
              </Text>
              {!!p.detail && (
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {p.detail}
                </Text>
              )}
            </Pressable>
          ))}
        </View>
      )}
      <View className="mx-3 gap-1.5 rounded-[22px] border border-border bg-card px-2.5 pt-2 pb-2 shadow-sm">
        <Chips chatKey={key} />
        <TextInput
          value={text}
          onChangeText={(v) => setDraft(key, v)}
          onSelectionChange={(e) => setCaret(e.nativeEvent.selection.end)}
          multiline
          placeholder={running ? t('Working · a message waits for this turn') : t('Message')}
          placeholderTextColorClassName="accent-faint"
          className="max-h-40 min-h-9 px-1.5 py-1.5 text-base leading-[22px] text-foreground"
        />
        <View className="flex-row items-center gap-1">
          <AttachButton chatKey={key} onText={insert} />
          <Pressable
            onPress={() => router.push({ pathname: '/agent-options', params: { agentId: agent.id } })}
            className="h-8 max-w-[220px] shrink flex-row items-center gap-1 rounded-full px-2 active:bg-accent"
          >
            <Icon sf="sparkles" md="auto-awesome" size={13} color="muted-foreground" />
            <Text className="shrink text-xs text-muted-foreground" numberOfLines={1}>
              {chip}
            </Text>
          </Pressable>
          <WorkMarks agent={agent} />
          <View className="flex-1" />
          {running && canSend && (
            <Pressable onPress={sendAs} className="h-8 items-center justify-center rounded-full px-2 active:bg-accent">
              <Text className="text-xs text-muted-foreground">{t('Send as')}</Text>
            </Pressable>
          )}
          {running && !canSend ? (
            <Pressable onPress={() => session()?.stopAgent(agent.id)} className="size-8 items-center justify-center rounded-full bg-foreground active:opacity-70">
              <View className="size-3 rounded-sm bg-background" />
            </Pressable>
          ) : (
            <Pressable onPress={send} disabled={!canSend} className={`size-8 items-center justify-center rounded-full bg-primary ${canSend ? 'active:opacity-80' : 'opacity-40'}`}>
              <Icon sf="arrow.up" md="arrow-upward" size={16} color="primary-foreground" weight="semibold" />
            </Pressable>
          )}
        </View>
      </View>
    </View>
  )
}
