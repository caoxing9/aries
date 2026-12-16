// The message box at a conversation's foot: what is typed with what it
// carries (pictures, files, `@` paths) as chips in the text, as the Mac's
// composer has them; `/` commands and `@` paths as they are typed, the agent's model,
// and send / stop. Over it, the messages queued for the turn's end.

import { MenuView } from '@react-native-menu/menu'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import * as Haptics from '@/lib/haptics'
import { Image } from 'expo-image'
import * as ImagePicker from 'expo-image-picker'
import { router } from 'expo-router'
import { memo, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { applyPick, filterCommands, type Queued, relativeTo, sentSegments, triggerAt } from '@aries/core/conversation'
import { filterMentionableProviders, mentionIssue, parseLeadingModelMentions } from '@aries/core/mentions'
import { type Agent, isRunning, type Model, type Provider, providerFamily } from '@aries/core/model'
import { modelLabel, modesOf, thinkingOptions } from '@aries/core/models'
import { hidden, hint, native, type Native } from '@aries/core/slash'
import { ChipInput } from '@/components/ChipInput'
import { PictureViewer } from '@/components/PictureViewer'
import { Glass } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { playSound } from '@/lib/sounds'
import {
  addFile,
  addImage,
  bracketName,
  clearAttachments,
  editQueued,
  imagesJson,
  loadCommands,
  messageOf,
  nextSendBehavior,
  OBJECT,
  payloadOf,
  pickMention,
  removeAttachment,
  removeFromQueue,
  sendFromComposer,
  setDraft,
  setSendNextAs,
  steerNow,
  suggestFiles,
  useChat,
} from './store'
import { planPicked } from './picked'
import { cancelDictation, useDictation } from './dictation'
import { DictationBar, DictationWords, MicButton, useDictating } from './DictationBar'
import { SentChip } from './Rows'
import { askForRecentPhotos, RecentPhoto } from './RecentPhoto'
import { newConversationPlace } from '@/features/projects/newPlace'
import { dispatchMentionedModels } from '@/features/orchestration/store'

const NO_LIST: never[] = []
/** Android's round ripple under a small icon button (these have no pressed look of their own; iOS ignores it). */
const ICON_RIPPLE = { borderless: true, radius: 16 } as const

/**
 * Pictures from the library or the camera, as the service takes them (base64);
 * videos from the library, uploaded to the computer as files are.
 */
async function pickMedia(key: string, camera: boolean): Promise<void> {
  const options: ImagePicker.ImagePickerOptions = {
    mediaTypes: camera ? ['images'] : ['images', 'videos'],
    base64: true,
    quality: 0.8,
    allowsMultipleSelection: !camera,
    selectionLimit: 10,
  }
  if (camera) {
    const permission = await ImagePicker.requestCameraPermissionsAsync()
    if (!permission.granted) return
  } else await askForRecentPhotos()
  const result = camera
    ? await ImagePicker.launchCameraAsync(options)
    : await ImagePicker.launchImageLibraryAsync(options)
  if (result.canceled) return
  for (const asset of result.assets) {
    const plan = planPicked(asset)
    if (plan.kind === 'too-large') {
      notify(tf('“{}” is too large to attach', plan.name), 'error')
    } else if (plan.kind === 'video') {
      try {
        const bytes = new Uint8Array(await new File(asset.uri).arrayBuffer())
        void addFile(key, { name: plan.name, mime: plan.mime, bytes })
      } catch (error) {
        notify(tf('Could not upload “{}”: {}', plan.name, (error as Error).message), 'error')
      }
    } else if (asset.base64) {
      addImage(key, { name: plan.name, mime: plan.mime, data: asset.base64, uri: asset.uri })
    }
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

/** A message left: a light tap, and its sound. */
export function sent(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  playSound('sent')
}

/** Whether draft `key` has anything to send: words, a chip, or a fork's conversation. */
export const useCanSend = (key: string, contextKey?: string) =>
  useChat(
    (s) =>
      !!(s.drafts[key] ?? '').replaceAll(OBJECT, '').trim() ||
      (s.chips[key]?.length ?? 0) > 0 ||
      (s.attachments[key]?.length ?? 0) > 0 ||
      (!!contextKey && (s.attachments[contextKey]?.length ?? 0) > 0),
  )

/** What stands beside the draft rather than in it: a fork's conversation, given to the new agent to read. */
export function Chips({ chatKey, className }: { chatKey: string; className?: string }) {
  const all = useChat((s) => s.attachments[chatKey] ?? NO_LIST)
  const list = useMemo(() => all.filter((a) => a.kind === 'file' && a.context), [all])
  if (!list.length) return null
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      className={className}
      contentContainerClassName="gap-2 px-1 pb-1"
    >
      {list.map((a) => (
        <View
          key={a.id}
          className="flex-row items-center gap-1.5 rounded-xl border border-border bg-secondary py-1 pr-1 pl-1"
        >
          {a.kind === 'image' ? (
            <Image source={{ uri: a.uri }} style={{ width: 32, height: 32, borderRadius: 8 }} contentFit="cover" />
          ) : a.status === 'uploading' ? (
            <ActivityIndicator size="small" />
          ) : (
            <Icon
              sf={a.status === 'failed' ? 'exclamationmark.triangle' : 'doc'}
              md={a.status === 'failed' ? 'error-outline' : 'description'}
              size={16}
              color={a.status === 'failed' ? 'destructive' : 'muted-foreground'}
            />
          )}
          {a.kind === 'file' && (
            <Text className="max-w-[140px] text-xs text-foreground" numberOfLines={1}>
              {a.name}
            </Text>
          )}
          <Pressable
            onPress={() => removeAttachment(chatKey, a.id)}
            hitSlop={8}
            android_ripple={ICON_RIPPLE}
            className="size-6 items-center justify-center"
          >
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
  const [shown, setShown] = useState<string | null>(null)
  if (!queue.length) return null
  return (
    <View className="mx-3 mb-2 rounded-2xl border border-border bg-card px-3 pt-2 pb-1">
      <View className="flex-row items-center gap-1.5 pb-1">
        <Icon sf="clock.arrow.circlepath" md="history" size={12} color="faint" />
        <Text className="text-xs text-faint">
          {queue.length === 1
            ? t('Queued · sent when this turn ends')
            : tf('Queued · {}, sent one by one as each turn ends', queue.length)}
        </Text>
      </View>
      {queue.map((q) => (
        <View key={q.id} className="min-h-9 flex-row items-center gap-1">
          <QueuedLine item={q} onOpen={setShown} />
          <Pressable
            hitSlop={6}
            android_ripple={ICON_RIPPLE}
            onPress={() => editQueued(agent.id, q.id)}
            className="size-8 items-center justify-center"
          >
            <Icon sf="pencil" md="edit" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable
            hitSlop={6}
            android_ripple={ICON_RIPPLE}
            onPress={() => steerNow(agent, q.id)}
            className="size-8 items-center justify-center"
          >
            <Icon sf="arrow.up" md="arrow-upward" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable
            hitSlop={6}
            android_ripple={ICON_RIPPLE}
            onPress={() => removeFromQueue(agent.id, q.id)}
            className="size-8 items-center justify-center"
          >
            <Icon sf="xmark" md="close" size={14} color="muted-foreground" />
          </Pressable>
        </View>
      ))}
      <PictureViewer uri={shown} onClose={() => setShown(null)} />
    </View>
  )
}

/**
 * A queued message on one line, as it was typed: its pictures and files the
 * chips they were in the composer (as a sent message's), a picture's opening
 * large; the pictures its words do not name, at its end.
 */
function QueuedLine({ item, onOpen }: { item: Queued; onOpen: (uri: string) => void }) {
  const pictures = useMemo(
    () => item.images.map((i) => ({ name: bracketName(i.name), uri: `data:${i.mime};base64,${i.data}` })),
    [item.images],
  )
  const free = [...pictures]
  const parts = sentSegments(item.text.replace(/\n/g, ' '))
  const chip = (name: string, key: string | number) => {
    const at = free.findIndex((p) => p.name === name)
    const thumb = at >= 0 ? free.splice(at, 1)[0].uri : undefined
    return <SentChip key={key} name={name} thumb={thumb} scale={1} onOpen={() => thumb && onOpen(thumb)} />
  }
  const line = parts.map((p, i) => ('text' in p ? p.text : chip(p.chip, i)))
  const rest = [...free].map((p) => chip(p.name, `rest-${p.name}`))
  return (
    // A chip opening the line: a zero-width space before it carries the text's line height (as a sent bubble's).
    <Text
      className="flex-1 text-sm text-muted-foreground"
      style={{ lineHeight: 24, paddingBottom: 3, marginBottom: -3 }}
      numberOfLines={1}
    >
      {parts[0] && 'chip' in parts[0] ? '\u200B' : null}
      {!parts.length && rest.length ? '\u200B' : null}
      {line}
      {rest}
    </Text>
  )
}

/** The pill's +: a picture or video from the library, a picture from the camera, or files, into composer `chatKey` (the system's menu). */
export function AttachButton({ chatKey }: { chatKey: string }) {
  const run: Record<string, () => void> = {
    library: () => void pickMedia(chatKey, false),
    camera: () => void pickMedia(chatKey, true),
    files: () => void pickFiles(chatKey),
  }
  return (
    <MenuView
      preferredMenuElementOrder="fixed"
      actions={[
        { id: 'library', title: t('Photo Library'), image: 'photo.on.rectangle' },
        { id: 'camera', title: t('Take Photo'), image: 'camera' },
        { id: 'files', title: t('Choose Files'), image: 'folder' },
      ]}
      onPressAction={({ nativeEvent }) => run[nativeEvent.event]?.()}
      onOpenMenu={() => void Haptics.selectionAsync()}
    >
      <View
        accessibilityRole="button"
        accessibilityLabel={t('Attach')}
        className="size-10 items-center justify-center rounded-full"
      >
        <Icon sf="plus" md="add" size={24} color="foreground" />
      </View>
    </MenuView>
  )
}

/**
 * The agent's model in the pill: its mark and a chevron, opening the sheet of
 * model, thinking level and mode. `label` (what is chosen) is read out.
 */
export function ModelChip({
  family,
  provider,
  label,
  onPress,
}: {
  family: string
  provider?: string
  label: string
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={() => {
        void Haptics.selectionAsync()
        onPress()
      }}
      accessibilityRole="button"
      accessibilityLabel={label ? `${t('Model')}: ${label}` : t('Model')}
      hitSlop={4}
      className="h-9 flex-row items-center gap-1 rounded-full pr-1 pl-1.5 active:bg-accent"
    >
      <ProviderMark family={family} provider={provider} size={20} />
      <Icon sf="chevron.down" md="expand-more" size={12} color="muted-foreground" weight="semibold" />
    </Pressable>
  )
}

async function runNativeOnPhone(cmd: Native, agent: Agent, cwd: string, providers: readonly Provider[]): Promise<void> {
  switch (cmd.kind) {
    case 'model':
    case 'permissions':
      router.push({ pathname: '/agent-options', params: { agentId: agent.id } })
      return
    case 'clear':
      // In this conversation's place, where the bar's New conversation starts.
      if (agent.workspaceId) {
        const workspaces = session()?.store.getState().workspaces
        const here = workspaces?.[agent.workspaceId]
        router.replace({
          pathname: '/new',
          params: here && workspaces ? newConversationPlace(here, workspaces) : { workspaceId: agent.workspaceId },
        })
      }
      return
    case 'resume':
      router.navigate('/(tabs)/(chats)')
      return
    case 'usage':
      router.navigate('/(tabs)/usage')
      return
    case 'config':
      router.navigate('/(tabs)/settings')
      return
    case 'status': {
      const conn = session()?.store.getState().conn
      const host = conn?.status === 'open' ? `${conn.hostname} · ${tf('service {}', conn.version)}` : t('Not connected')
      notify([host, agent.model ?? agent.provider, agent.modeId].filter(Boolean).join(' · '))
      return
    }
    case 'memory': {
      if (!agent.workspaceId || !cwd) {
        notify(t('Open a workspace to run it in a terminal'))
        return
      }
      let name = 'AGENTS.md'
      try {
        const p = await session()?.client.request('file_explorer_request', { cwd, path: '.', mode: 'list' })
        const raw = (p?.directory as { entries?: unknown } | undefined)?.entries
        const names = (Array.isArray(raw) ? raw : []).map((e) => String((e as { name?: string }).name ?? ''))
        const fam = providerFamily(agent.provider, providers)
        if (!names.includes('AGENTS.md')) {
          if ((fam === 'antigravity' || fam === 'gemini') && names.includes('GEMINI.md')) name = 'GEMINI.md'
          else if (names.includes('CLAUDE.md')) name = 'CLAUDE.md'
          else if (names.includes('GEMINI.md')) name = 'GEMINI.md'
        }
      } catch {
        // Default to AGENTS.md when directory listing is unavailable.
      }
      router.push({ pathname: '/file', params: { workspaceId: agent.workspaceId, path: name } })
      return
    }
    case 'mcp':
    case 'terminal':
      notify(t('Available in Aries on the desktop'))
      return
  }
}

/** The pill's height on one line. */
export const FIELD = 52

/**
 * A composer's row: one glass pill, the + at its start, the field, then what
 * goes at its end (the model, the microphone, send / stop), the ends kept at
 * the last line as the field grows. 16 from each side of the screen. While
 * composer `chatKey` is dictated into, the pill is the recording instead
 * (`DictationBar.tsx`), what was said so far floating over it; the field stays
 * under it (and keeps the keyboard), unseen.
 */
export function ComposerBar({
  chatKey,
  attach,
  field,
  trailing,
}: {
  chatKey?: string
  attach: React.ReactNode
  field: React.ReactNode
  trailing: React.ReactNode
}) {
  const dictating = useDictating(chatKey)
  // Gone (another screen, another conversation) while dictated into: the dictation with it.
  useEffect(
    () => () => {
      if (chatKey && useDictation.getState().key === chatKey) cancelDictation()
    },
    [chatKey],
  )
  return (
    <View className="mx-4">
      {dictating && <DictationWords />}
      <Glass interactive style={{ minHeight: FIELD, borderRadius: FIELD / 2 }}>
        <View
          className="flex-row items-end"
          style={dictating ? { opacity: 0 } : undefined}
          pointerEvents={dictating ? 'none' : 'auto'}
        >
          <View className="items-center justify-center pl-1.5" style={{ height: FIELD }}>
            {attach}
          </View>
          <View className="flex-1">{field}</View>
          <View className="flex-row items-center gap-0.5 pr-2" style={{ height: FIELD }}>
            {trailing}
          </View>
        </View>
        {dictating && (
          <View style={[StyleSheet.absoluteFill, { justifyContent: 'flex-end' }]}>
            <DictationBar height={FIELD} />
          </View>
        )}
      </Glass>
    </View>
  )
}

export function SendButton({
  onPress,
  enabled,
  busy = false,
}: {
  onPress: () => void
  enabled: boolean
  busy?: boolean
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={t('Send')}
      className={`size-9 items-center justify-center rounded-full bg-primary ${enabled ? 'active:opacity-80' : busy ? '' : 'opacity-40'}`}
    >
      {busy ? (
        <ActivityIndicator size="small" color="#fff" />
      ) : (
        <Icon sf="arrow.up" md="arrow-upward" size={18} color="primary-foreground" weight="semibold" />
      )}
    </Pressable>
  )
}

/**
 * The gap under a composer at rest: as Messages' field sits on iOS 26, 6
 * into the home indicator's band (28 of 34 on an iPhone 17 Pro, the same as
 * its gap at either side); 8 where there is no band.
 */
export const restingBottom = (inset: number): number => Math.max(inset - 6, 8)

/**
 * Memoized on its agent and inset: the conversation's stream (the timeline) never reaches it.
 * It follows the app's language itself, the parent no longer re-rendering it for that.
 */
export const Composer = memo(function Composer({ agent, bottom }: { agent: Agent; bottom: number }) {
  useZh()
  const key = agent.id
  const text = useChat((s) => s.drafts[key] ?? '')
  const commands = useChat((s) => s.commands[key])
  const suggestions = useChat((s) => s.suggestions)
  const providers = useApp((s) => s.providers)
  const provider = providers.find((p) => p.id === agent.provider)
  const fam = providerFamily(agent.provider, providers)
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const [caret, setCaret] = useState(0)
  const [dispatching, setDispatching] = useState(false)
  const running = isRunning(agent)
  const trigger = triggerAt(text, caret)

  // The commands are asked for once each time the list opens, not for
  // each letter typed after the `/`.
  const slash = trigger?.kind === 'slash'
  useEffect(() => {
    if (slash) loadCommands(key)
  }, [slash, key])
  const mention = trigger?.kind === 'mention' ? trigger.query : null
  useEffect(() => {
    if (mention !== null && cwd) suggestFiles(cwd, mention)
  }, [mention, cwd])

  const picks = useMemo(() => {
    if (trigger?.kind === 'slash' && Array.isArray(commands))
      return filterCommands(
        commands.filter((c) => !hidden(c.name)),
        trigger.query,
        8,
      ).map((c) => {
        const h = hint(c.name, fam)
        const detail = h ? (c.description ? `${c.description} · ${t(h)}` : t(h)) : c.description
        return {
          id: c.name,
          kind: 'slash' as const,
          label: `/${c.name}`,
          argHint: c.hint || undefined,
          detail,
          providerLabel: undefined as string | undefined,
          models: undefined as Model[] | undefined,
          insert: undefined as string | undefined,
        }
      })
    if (trigger?.kind === 'mention') {
      const modelPicks = filterMentionableProviders(providers, agent.provider, trigger.query).map((mp) => {
        const firstModel = mp.models[0]
        return {
          id: `model:${mp.provider.id}`,
          kind: 'model' as const,
          label: `@${mp.provider.label}`,
          argHint: undefined,
          detail: firstModel ? firstModel.label : '',
          providerId: mp.provider.id,
          providerLabel: mp.provider.label,
          models: mp.models,
          // Always insert the unambiguous provider id so accounts with identical labels dispatch accurately.
          insert: firstModel ? `@${mp.provider.id}:${firstModel.id} ` : `@${mp.provider.id} `,
        }
      })
      const filePicks = (suggestions?.entries ?? []).slice(0, Math.max(0, 8 - modelPicks.length)).map((s) => ({
        id: relativeTo(s.path, cwd),
        kind: 'file' as const,
        label: relativeTo(s.path, cwd) + (s.directory ? '/' : ''),
        argHint: undefined,
        detail: '',
        providerId: undefined as string | undefined,
        providerLabel: undefined as string | undefined,
        models: undefined as Model[] | undefined,
        insert: undefined as string | undefined,
      }))
      return [...modelPicks, ...filePicks]
    }
    return []
  }, [trigger?.kind, trigger?.query, commands, suggestions, cwd, fam, providers, agent.provider])

  const send = () => {
    if (dispatching) return
    const attached = useChat.getState().attachments[key] ?? NO_LIST
    const rawMsg = messageOf(key)
    const cmd = attached.length ? null : native(rawMsg, fam)
    if (cmd) {
      setSendNextAs(null)
      setDraft(key, '', 0)
      sent()
      void runNativeOnPhone(cmd, agent, cwd, providers)
      return
    }
    const direct = parseLeadingModelMentions(rawMsg, providers)
    const issue = mentionIssue(direct, text.replaceAll(OBJECT, ''), providers, attached, {
      queued: running && nextSendBehavior() === 'queue',
    })
    if (issue) {
      setSendNextAs(null)
      notify(issue, 'error')
      return
    }
    if (direct) {
      setSendNextAs(null)
      if (!direct.prompt.trim()) {
        notify(t('Add a prompt after @model'))
        return
      }
      const submittedDraft = useChat.getState().drafts[key] ?? ''
      const submittedChips = useChat.getState().chips[key]
      const { images, attachments } = payloadOf(attached)
      setDispatching(true)
      void dispatchMentionedModels(agent, direct.targets, direct.prompt, { images: imagesJson(images), attachments })
        .then(({ created, failedTargets }) => {
          if ((useChat.getState().drafts[key] ?? '') !== submittedDraft) return
          if (useChat.getState().chips[key] !== submittedChips) return
          if (failedTargets.length === 0 && created.length > 0) {
            setDraft(key, '', 0)
            if (attached.length) clearAttachments(key)
            sent()
          } else if (created.length > 0 && failedTargets.length > 0) {
            const retryTokens = failedTargets.map((x) => `@${x.provider}${x.model ? `:${x.model}` : ''}`).join(' ')
            const suffix = parseLeadingModelMentions(submittedDraft, providers)?.prompt ?? direct.prompt
            const next = `${retryTokens} ${suffix}`.trim()
            setDraft(key, next, next.length)
          }
        })
        .finally(() => setDispatching(false))
      return
    }
    if (sendFromComposer(agent)) sent()
  }
  const thinking = thinkingOptions(provider, agent.model).find((o) => o.id === agent.thinkingId)?.label
  const mode = modesOf(agent, provider).find((m) => m.id === agent.modeId)?.label
  const chip = [modelLabel(provider, agent.model), thinking, mode].filter(Boolean).join(' · ')
  const canSend = useCanSend(key)
  const dictating = useDictating(key)
  const suggestion = !running && !text && !canSend && !dispatching && !dictating && agent.promptSuggestion

  return (
    <View style={{ paddingBottom: bottom }}>
      <Queue agent={agent} />
      {suggestion ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tf('Use suggestion “{}”', suggestion)}
          onPress={() => {
            const state = useChat.getState()
            if (state.drafts[key] || state.attachments[key]?.length || state.chips[key]?.length) return
            setDraft(key, suggestion)
            setCaret(suggestion.length)
          }}
          className="mx-4 mb-2 min-h-11 flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3 py-2 active:bg-accent"
        >
          <Text className="flex-1 text-sm text-foreground" numberOfLines={2}>
            {suggestion}
          </Text>
          <Icon sf="arrow.down.left" md="south-west" size={14} color="muted-foreground" />
        </Pressable>
      ) : null}
      {picks.length > 0 && (
        <View className="mx-4 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
          {picks.map((p, i) => (
            <Pressable
              key={p.id}
              onPress={() => {
                if (!trigger) return
                if (p.kind === 'model' && p.insert) {
                  const nextText = text.slice(0, trigger.from) + p.insert + text.slice(trigger.to)
                  const nextCaret = trigger.from + p.insert.length
                  setDraft(key, nextText, nextCaret)
                  setCaret(nextCaret)
                  return
                }
                if (trigger.kind === 'mention') {
                  pickMention(key, trigger.from, trigger.to, p.id, p.label.endsWith('/'))
                  setCaret(trigger.from + 2)
                  return
                }
                const next = applyPick(text, trigger, p.id)
                setDraft(key, next.text, next.caret)
                setCaret(next.caret)
              }}
              className={`gap-0.5 px-3 py-2 active:bg-accent ${i ? 'border-t border-border' : ''}`}
            >
              <View className="flex-row items-center gap-1.5">
                <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
                  {p.label}
                </Text>
                {!!p.argHint && (
                  <Text className="shrink font-mono text-xs text-muted-foreground" numberOfLines={1}>
                    {p.argHint}
                  </Text>
                )}
              </View>
              {!!p.detail && !(p.kind === 'model' && p.models && p.models.length > 1) && (
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {p.detail}
                </Text>
              )}
              {p.kind === 'model' && p.providerId && p.models && p.models.length > 1 && (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  className="mt-1"
                  contentContainerClassName="flex-row gap-1.5"
                >
                  {p.models.slice(0, 6).map((m) => (
                    <Pressable
                      key={m.id}
                      onPress={(e) => {
                        e.stopPropagation()
                        if (!trigger) return
                        const inserted = `@${p.providerId}:${m.id} `
                        const nextText = text.slice(0, trigger.from) + inserted + text.slice(trigger.to)
                        const nextCaret = trigger.from + inserted.length
                        setDraft(key, nextText, nextCaret)
                        setCaret(nextCaret)
                      }}
                      className="rounded-lg bg-secondary px-2 py-1 active:bg-primary/15"
                    >
                      <Text className="text-[11px] font-medium text-foreground">{m.label}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              )}
            </Pressable>
          ))}
        </View>
      )}
      <RecentPhoto chatKey={key}>
        <ComposerBar
          chatKey={key}
          attach={<AttachButton chatKey={key} />}
          field={
            <ChipInput
              chatKey={key}
              placeholder={running ? t('Working · a message waits for this turn') : t('Message')}
              minHeight={FIELD}
              maxHeight={160}
              insetX={8}
              insetY={(FIELD - 22) / 2}
              onCaret={setCaret}
              workspaceId={agent.workspaceId}
              cwd={cwd}
            />
          }
          trailing={
            <>
              <ModelChip
                family={fam}
                provider={agent.provider}
                label={chip}
                onPress={() => router.push({ pathname: '/agent-options', params: { agentId: agent.id } })}
              />
              <MicButton chatKey={key} />
              {running && !canSend ? (
                <Pressable
                  onPress={() => session()?.stopAgent(agent.id)}
                  accessibilityRole="button"
                  accessibilityLabel={t('Stop')}
                  className="size-9 items-center justify-center rounded-full bg-foreground active:opacity-70"
                >
                  <View className="size-3 rounded-sm bg-background" />
                </Pressable>
              ) : (
                <SendButton onPress={send} enabled={canSend && !dispatching} />
              )}
            </>
          }
        />
      </RecentPhoto>
    </View>
  )
})
