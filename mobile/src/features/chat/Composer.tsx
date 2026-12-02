// The message box at a conversation's foot: what is typed with what it
// carries (pictures, files, `@` paths) as chips in the text, as the Mac's
// composer has them; `/` commands and `@` paths as they are typed, the agent's model,
// how a message goes while the agent works, and send / stop. Over it, the
// messages queued for the turn's end.

import { MenuView } from '@react-native-menu/menu'
import * as DocumentPicker from 'expo-document-picker'
import { File } from 'expo-file-system'
import * as Haptics from 'expo-haptics'
import { Image } from 'expo-image'
import * as ImagePicker from 'expo-image-picker'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native'
import Svg, { Circle } from 'react-native-svg'
import { applyPick, filterCommands, relativeTo, triggerAt } from '@aries/core/conversation'
import { type Agent, isRunning, type Provider, providerFamily } from '@aries/core/model'
import { modelLabel, modesOf, thinkingOptions } from '@aries/core/models'
import { hidden, hint, native, type Native } from '@aries/core/slash'
import { ChipInput } from '@/components/ChipInput'
import { Glass } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { session, useApp } from '@/lib/app'
import { isZh, t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { useColors } from '@/lib/theme'
import {
  addFile,
  addImage,
  editQueued,
  loadCommands,
  messageOf,
  OBJECT,
  pickMention,
  removeAttachment,
  removeFromQueue,
  sendFromComposer,
  type SendBehavior,
  setDraft,
  setSendNextAs,
  steerNow,
  suggestFiles,
  useChat,
} from './store'
import { MicButton, stopDictation } from './Dictation'
import { askForRecentPhotos, RecentPhoto } from './RecentPhoto'

const NO_LIST: never[] = []

/** Pictures from the library or the camera, as the service takes them (base64). */
async function pickImages(key: string, camera: boolean): Promise<void> {
  const options: ImagePicker.ImagePickerOptions = {
    mediaTypes: ['images'],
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
    if (!asset.base64) continue
    const mime = asset.mimeType ?? 'image/jpeg'
    addImage(key, {
      name: asset.fileName ?? `image.${mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'jpg'}`,
      mime,
      data: asset.base64,
      uri: asset.uri,
    })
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
export function Chips({ chatKey }: { chatKey: string }) {
  const all = useChat((s) => s.attachments[chatKey] ?? NO_LIST)
  const list = useMemo(() => all.filter((a) => a.kind === 'file' && a.context), [all])
  if (!list.length) return null
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2 px-1 pb-1">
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
          <Text className="flex-1 text-sm text-muted-foreground" numberOfLines={1}>
            {q.text || (q.images.length ? `[${q.images[0].name}]` : '')}
          </Text>
          <Pressable
            hitSlop={6}
            onPress={() => editQueued(agent.id, q.id)}
            className="size-8 items-center justify-center"
          >
            <Icon sf="pencil" md="edit" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable hitSlop={6} onPress={() => steerNow(agent, q.id)} className="size-8 items-center justify-center">
            <Icon sf="arrow.up" md="arrow-upward" size={14} color="muted-foreground" />
          </Pressable>
          <Pressable
            hitSlop={6}
            onPress={() => removeFromQueue(agent.id, q.id)}
            className="size-8 items-center justify-center"
          >
            <Icon sf="xmark" md="close" size={14} color="muted-foreground" />
          </Pressable>
        </View>
      ))}
    </View>
  )
}

/** The pill's +: a picture from the library or the camera, or files, into composer `chatKey` (the system's menu). */
export function AttachButton({ chatKey }: { chatKey: string }) {
  const run: Record<string, () => void> = {
    library: () => void pickImages(chatKey, false),
    camera: () => void pickImages(chatKey, true),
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
export function ModelChip({ family, label, onPress }: { family: string; label: string; onPress: () => void }) {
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
      <ProviderMark family={family} size={20} />
      <Icon sf="chevron.down" md="expand-more" size={12} color="muted-foreground" weight="semibold" />
    </Pressable>
  )
}

const BEHAVIOR_ICONS: Record<SendBehavior, string> = {
  steer: 'arrow.turn.down.right',
  interrupt: 'stop.circle',
  queue: 'clock',
}

const BEHAVIORS: [SendBehavior, string, string][] = [
  ['steer', 'Steer', 'Into this turn, now'],
  ['interrupt', 'Interrupt', 'Stop this turn and send'],
  ['queue', 'Queue', 'After this turn ends'],
]

async function runNativeOnPhone(cmd: Native, agent: Agent, cwd: string, providers: readonly Provider[]): Promise<void> {
  switch (cmd.kind) {
    case 'model':
    case 'permissions':
      router.push({ pathname: '/agent-options', params: { agentId: agent.id } })
      return
    case 'clear':
      if (agent.workspaceId) router.push({ pathname: '/new', params: { workspaceId: agent.workspaceId } })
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

function shortTokens(n: number): string {
  if (isZh() && n >= 10_000) {
    const w = n / 10_000
    return `${(w >= 100 ? w.toFixed(0) : w.toFixed(1)).replace(/\.0$/, '')}万`
  }
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`
  return String(n)
}

function ContextMeter({ agent }: { agent: Agent }) {
  const colors = useColors()
  if (!agent.contextUsed || !agent.contextMax) return null
  const pct = Math.min(100, Math.max(0, (agent.contextUsed / agent.contextMax) * 100))
  const r = 5.5
  const c = 2 * Math.PI * r
  const on = (c * pct) / 100
  const stroke = pct >= 90 ? colors.destructive : pct >= 80 ? colors.warning : colors['muted-foreground']
  const textTone = pct >= 90 ? 'text-destructive' : pct >= 80 ? 'text-warning' : 'text-muted-foreground'
  const label = `${pct.toFixed(0)}%`
  return (
    <Pressable
      accessibilityLabel={tf('{}% context used', pct.toFixed(0))}
      onPress={() =>
        notify(
          `${t('Context')} · ${tf('{}% used', pct.toFixed(0))} (${shortTokens(agent.contextUsed!)} / ${shortTokens(agent.contextMax!)})`,
        )
      }
      className="h-8 shrink-0 flex-row items-center gap-1 rounded-full px-1.5 active:bg-accent"
    >
      <Svg width={14} height={14} viewBox="0 0 16 16">
        <Circle cx={8} cy={8} r={r} fill="none" stroke={stroke} strokeOpacity={0.22} strokeWidth={2.5} />
        <Circle
          cx={8}
          cy={8}
          r={r}
          fill="none"
          stroke={stroke}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeDasharray={`${on.toFixed(2)} ${c.toFixed(2)}`}
          rotation={-90}
          origin="8, 8"
        />
      </Svg>
      <Text className={`font-mono text-[11px] ${textTone}`}>{label}</Text>
    </Pressable>
  )
}

/** The pill's height on one line. */
export const FIELD = 52

/**
 * A composer's row: one glass pill, the + at its start, the field, then what
 * goes at its end (the model, the microphone, send / stop), the ends kept at
 * the last line as the field grows. 16 from each side of the screen.
 */
export function ComposerBar({
  attach,
  field,
  trailing,
}: {
  attach: React.ReactNode
  field: React.ReactNode
  trailing: React.ReactNode
}) {
  return (
    <View className="mx-4">
      <Glass interactive style={{ minHeight: FIELD, borderRadius: FIELD / 2 }}>
        <View className="flex-row items-end">
          <View className="items-center justify-center pl-1.5" style={{ height: FIELD }}>
            {attach}
          </View>
          <View className="flex-1">{field}</View>
          <View className="flex-row items-center gap-0.5 pr-2" style={{ height: FIELD }}>
            {trailing}
          </View>
        </View>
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

export function Composer({ agent, bottom }: { agent: Agent; bottom: number }) {
  const key = agent.id
  const text = useChat((s) => s.drafts[key] ?? '')
  const commands = useChat((s) => s.commands[key])
  const suggestions = useChat((s) => s.suggestions)
  const providers = useApp((s) => s.providers)
  const provider = providers.find((p) => p.id === agent.provider)
  const fam = providerFamily(agent.provider, providers)
  const cwd = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined)) ?? agent.cwd
  const [caret, setCaret] = useState(0)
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
          label: `/${c.name}`,
          argHint: c.hint || undefined,
          detail,
        }
      })
    if (trigger?.kind === 'mention' && suggestions)
      return suggestions.entries.slice(0, 8).map((s) => ({
        id: relativeTo(s.path, cwd),
        label: relativeTo(s.path, cwd) + (s.directory ? '/' : ''),
        argHint: undefined,
        detail: '',
      }))
    return []
  }, [trigger?.kind, trigger?.query, commands, suggestions, cwd, fam])

  const send = () => {
    stopDictation()
    const attached = useChat.getState().attachments[key] ?? NO_LIST
    const cmd = attached.length ? null : native(messageOf(key), fam)
    if (cmd) {
      setSendNextAs(null)
      setDraft(key, '', 0)
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
      void runNativeOnPhone(cmd, agent, cwd, providers)
      return
    }
    if (sendFromComposer(agent)) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  }
  const sendAs = (b: SendBehavior) => {
    setSendNextAs(b)
    send()
  }
  const thinking = thinkingOptions(provider, agent.model).find((o) => o.id === agent.thinkingId)?.label
  const mode = modesOf(agent, provider).find((m) => m.id === agent.modeId)?.label
  const chip = [modelLabel(provider, agent.model), thinking, mode].filter(Boolean).join(' · ')
  const canSend = useCanSend(key)
  // What the agent offers to say next, as on the Mac: the field's placeholder while it is empty and the agent
  // idle; Use (the Mac's Tab) writes it in the field, to change or send.
  const suggestion = agent.promptSuggestion
  const offered = !!suggestion && !canSend && !running

  return (
    <View style={{ paddingBottom: bottom }}>
      <Queue agent={agent} />
      {picks.length > 0 && (
        <View className="mx-4 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
          {picks.map((p, i) => (
            <Pressable
              key={p.id}
              onPress={() => {
                if (!trigger) return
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
              {!!p.detail && (
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {p.detail}
                </Text>
              )}
            </Pressable>
          ))}
        </View>
      )}
      <RecentPhoto chatKey={key} />
      <ComposerBar
        attach={<AttachButton chatKey={key} />}
        field={
          <ChipInput
            chatKey={key}
            placeholder={offered ? suggestion : running ? t('Working · a message waits for this turn') : t('Message')}
            minHeight={FIELD}
            maxHeight={160}
            insetX={8}
            insetY={(FIELD - 22) / 2}
            onCaret={setCaret}
          />
        }
        trailing={
          <>
            <ContextMeter agent={agent} />
            <ModelChip
              family={fam}
              label={chip}
              onPress={() => router.push({ pathname: '/agent-options', params: { agentId: agent.id } })}
            />
            <MicButton chatKey={key} />
            {offered && (
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync()
                  setDraft(key, suggestion, suggestion.length)
                }}
                accessibilityRole="button"
                accessibilityLabel={`${t('Use suggestion')}: ${suggestion}`}
                className="h-7 items-center justify-center rounded-full bg-secondary px-2.5 active:opacity-60"
              >
                <Text className="text-[13px] font-medium text-foreground">{t('Use')}</Text>
              </Pressable>
            )}
            {running && canSend && (
              <MenuView
                title={t('Send as')}
                preferredMenuElementOrder="fixed"
                actions={BEHAVIORS.map(([b, label, detail]) => ({
                  id: b,
                  title: t(label),
                  subtitle: t(detail),
                  image: BEHAVIOR_ICONS[b],
                }))}
                onPressAction={({ nativeEvent }) => sendAs(nativeEvent.event as SendBehavior)}
              >
                <View
                  accessibilityRole="button"
                  accessibilityLabel={t('Send as')}
                  className="size-8 items-center justify-center rounded-full"
                >
                  <Icon sf="chevron.up.chevron.down" md="unfold-more" size={12} color="muted-foreground" />
                </View>
              </MenuView>
            )}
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
              <SendButton onPress={send} enabled={canSend} />
            )}
          </>
        }
      />
    </View>
  )
}
