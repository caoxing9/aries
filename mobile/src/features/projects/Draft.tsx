// A new conversation's draft: where it
// runs (the computer and the workspace, each a row that opens its
// choices), then the composer: the message, the agent and model it runs on
// (with its thinking level and mode) and Send. Sent, the conversation
// takes this screen's place. With no project on the computer yet, it runs
// in a folder of its own, made in Documents/Aries as it is sent.

import { MenuView, type MenuAction } from '@react-native-menu/menu'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Keyboard, Pressable, Text, View } from 'react-native'
import { KeyboardStickyView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, { useAnimatedStyle } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { type Project, type Provider, providerAvailable, type Workspace } from '@aries/core/model'
import { defaultsFor, modelLabel, thinkingOptions } from '@aries/core/models'
import { NEW_FOLDER_PARENT, newFolderProject } from '@aries/core/newFolder'
import type { NewAgentChoice } from '@aries/core/session'
import { ChipInput } from '@/components/ChipInput'
import { Icon } from '@/components/Icon'
import { AttachButton, Chips, useCanSend } from '@/features/chat/Composer'
import { clearAttachments, firstMessage, NEW_DRAFT, setDraft } from '@/features/chat/store'
import { session, useApp } from '@/lib/app'
import { switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { createInProject, initialChoice, loadLastChoice, rememberChoice, useLastChoice } from './store'

export function Draft({
  workspace,
  project,
  fresh,
  onChangePlace,
  onPickWorkspace,
}: {
  workspace?: Workspace
  project?: Project
  /** No project yet: a new folder in Documents/Aries, named from the message. */
  fresh?: boolean
  /** The whole list of workspaces, to choose another. */
  onChangePlace: () => void
  /** One of the recent workspaces, picked from the row's menu. */
  onPickWorkspace: (workspaceId: string) => void
}) {
  // The draft and what is in it wait under `NEW_DRAFT`, kept while another workspace is chosen; a fork's
  // conversation, under the workspace's own key.
  const contextKey = workspace ? `new:${workspace.id}` : `new:${project?.id ?? ''}`
  const hasContent = useCanSend(NEW_DRAFT, contextKey)
  useZh()
  const insets = useSafeAreaInsets()
  const providers = useApp((s) => s.providers)
  const conn = useApp((s) => s.conn)
  const last = useLastChoice((s) => s.choice)
  const [choice, setChoice] = useState<NewAgentChoice>(() => initialChoice(providers, last))
  const [busy, setBusy] = useState(false)
  useEffect(loadLastChoice, [])
  // The agents come after the screen (or the last choice is read late): chosen then.
  const [touched, setTouched] = useState(false)
  useEffect(() => {
    if (!touched && providers.length) setChoice(initialChoice(providers, last))
  }, [providers, last, touched])
  const choose = (next: NewAgentChoice) => {
    setTouched(true)
    setChoice(next)
  }

  const placeName = workspace
    ? workspace.name || workspace.branch || workspace.projectName
    : project
      ? project.name
      : fresh
        ? tf('New folder in {}', NEW_FOLDER_PARENT)
        : ''
  const projectName = workspace
    ? workspace.projectName
    : project
      ? project.rootPath
      : fresh
        ? t('A folder of its own, named from your first message')
        : ''
  const canSend =
    hasContent && !!choice.provider && !busy && (!!workspace || !!project || !!fresh) && conn.status === 'open'

  const send = async () => {
    if (!canSend) return
    setBusy(true)
    rememberChoice(choice)
    const first = firstMessage(NEW_DRAFT, contextKey)
    if (!first) {
      setBusy(false)
      return
    }
    const input = { ...choice, ...first }
    const id = workspace
      ? await session()?.createAgent(workspace.id, input)
      : project
        ? await createInProject(project, input)
        : fresh
          ? await inNewFolder(input)
          : null
    setBusy(false)
    if (!id) return
    setDraft(NEW_DRAFT, '', 0)
    clearAttachments(NEW_DRAFT)
    clearAttachments(contextKey)
    router.replace({ pathname: '/chat/[agentId]', params: { agentId: id } })
  }

  return (
    <View className="flex-1 bg-background">
      <Pressable className="flex-1 items-center justify-center px-8" onPress={Keyboard.dismiss} accessible={false}>
        <Hero>
          <View className="size-14 items-center justify-center rounded-2xl bg-primary/15">
            {workspace?.branch ? (
              <Icon sf="arrow.triangle.branch" md="call-split" size={26} color="primary" />
            ) : (
              <Icon sf="folder" md="folder" size={26} color="primary" />
            )}
          </View>
          <Text className="text-center text-xl font-semibold text-foreground" numberOfLines={2}>
            {placeName}
          </Text>
          {!!projectName && projectName !== placeName && (
            <Text className="text-center text-sm text-muted-foreground" numberOfLines={1}>
              {projectName}
            </Text>
          )}
        </Hero>
      </Pressable>
      <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
        <View className="gap-2 px-3" style={{ paddingBottom: insets.bottom + 8 }}>
          <ComputerRow />
          <WorkspaceRow
            current={workspace?.id}
            icon={workspace?.branch ? 'branch' : 'folder'}
            value={placeName}
            onPick={onPickWorkspace}
            onMore={onChangePlace}
          />
          <View className="gap-2 rounded-3xl border border-border bg-card px-3 pt-2 pb-2">
            <Chips chatKey={contextKey} />
            <ChipInput
              chatKey={NEW_DRAFT}
              placeholder={t('What should the agent do?')}
              minHeight={64}
              maxHeight={192}
              insetX={4}
              autoFocus
            />
            <View className="flex-row items-center gap-2">
              <AttachButton chatKey={NEW_DRAFT} />
              <ModelChip providers={providers} choice={choice} onChange={choose} loading={!providers.length} />
              <View className="flex-1" />
              <Pressable
                onPress={send}
                disabled={!canSend}
                accessibilityRole="button"
                accessibilityLabel={t('Send')}
                className={`size-8 items-center justify-center rounded-full bg-primary ${canSend || busy ? '' : 'opacity-40'}`}
              >
                {busy ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Icon sf="arrow.up" md="arrow-upward" size={16} color="primary-foreground" weight="semibold" />
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardStickyView>
    </View>
  )
}

/** A conversation in a new folder in Documents/Aries, added as a project first; the agent's id, or null. */
async function inNewFolder(input: Parameters<typeof createInProject>[1]): Promise<string | null> {
  const s = session()
  if (!s) return null
  try {
    const project = await newFolderProject(s.client, input.prompt)
    if (!project) return null
    s.store.setState((st) => ({ projects: { ...st.projects, [project.id]: project } }))
    return await createInProject(project, input)
  } catch (error) {
    notify(`Could not make the folder: ${(error as Error).message}`, 'error')
    return null
  }
}

/** Where it runs, large in the middle: it fades as the keyboard comes up and the composer rises over it. */
function Hero({ children }: { children: React.ReactNode }) {
  const { progress } = useReanimatedKeyboardAnimation()
  const style = useAnimatedStyle(() => ({
    opacity: 1 - progress.value,
    transform: [{ scale: 1 - progress.value * 0.08 }],
  }))
  return (
    <Animated.View style={style} className="items-center gap-3">
      {children}
    </Animated.View>
  )
}

/** A row that says a choice and opens its options: an icon, the value, and the up-down chevrons iOS gives such rows. */
function PickerRow({
  icon,
  value,
  label,
  onPress,
}: {
  icon: 'computer' | 'folder' | 'branch'
  value: string
  label: string
  onPress?: () => void
}) {
  const glyph =
    icon === 'computer' ? (
      <Icon sf="desktopcomputer" md="computer" size={17} color="muted-foreground" />
    ) : icon === 'branch' ? (
      <Icon sf="arrow.triangle.branch" md="call-split" size={17} color="muted-foreground" />
    ) : (
      <Icon sf="folder" md="folder" size={17} color="muted-foreground" />
    )
  const body = (
    <View className="h-[52px] flex-row items-center gap-3 rounded-2xl bg-secondary px-4">
      {glyph}
      <Text className="flex-1 text-base text-foreground" numberOfLines={1}>
        {value}
      </Text>
      <Icon sf="chevron.up.chevron.down" md="unfold-more" size={15} color="faint" />
    </View>
  )
  if (!onPress) return body
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      className="active:opacity-70"
    >
      {body}
    </Pressable>
  )
}

/** The workspace it starts in: the recent ones in the row's menu, then all of them (the list). */
function WorkspaceRow({
  current,
  icon,
  value,
  onPick,
  onMore,
}: {
  current?: string
  icon: 'folder' | 'branch'
  value: string
  onPick: (id: string) => void
  onMore: () => void
}) {
  const workspaces = useApp((s) => s.workspaces)
  const recent = useMemo(
    () =>
      Object.values(workspaces)
        .sort((a, b) => b.activityAt.localeCompare(a.activityAt))
        .slice(0, 6),
    [workspaces],
  )
  const actions: MenuAction[] = [
    ...recent.map((w) => ({
      id: w.id,
      title: w.name || w.branch || w.projectName,
      subtitle: w.projectName !== (w.name || w.branch) ? w.projectName : undefined,
      image: w.branch ? 'arrow.triangle.branch' : 'folder',
      state: (w.id === current ? 'on' : 'off') as 'on' | 'off',
    })),
    // None yet (a first conversation, in a new folder): a folder of the computer's instead.
    recent.length
      ? { id: '__more', title: t('All workspaces…'), image: 'list.bullet' }
      : { id: '__more', title: t('Choose folder…'), image: 'folder.badge.plus' },
  ]
  return (
    <MenuView
      title={t('Workspace')}
      preferredMenuElementOrder="fixed"
      actions={actions}
      onPressAction={({ nativeEvent }) => (nativeEvent.event === '__more' ? onMore() : onPick(nativeEvent.event))}
    >
      <PickerRow icon={icon} value={value} label={t('Workspace')} />
    </MenuView>
  )
}

/** The computer it runs on; another paired one chosen, the session moves there. */
function ComputerRow() {
  const hosts = useHosts((s) => s.hosts)
  const current = useHosts((s) => s.current)
  const name = hosts.find((h) => h.id === current)?.name ?? ''
  const actions: MenuAction[] = hosts.map((h) => ({
    id: h.id,
    title: h.name,
    image: 'desktopcomputer',
    state: h.id === current ? 'on' : 'off',
  }))
  return (
    <MenuView
      title={t('Computer')}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        // The workspaces are the other computer's then: one is chosen again there.
        if (nativeEvent.event !== current) switchHost(nativeEvent.event)
      }}
    >
      <PickerRow icon="computer" value={name} label={t('Computer')} />
    </MenuView>
  )
}

/** The agent and model, the thinking level and the mode: one chip, a menu of each. */
function ModelChip({
  providers,
  choice,
  onChange,
  loading,
}: {
  providers: Provider[]
  choice: NewAgentChoice
  onChange: (c: NewAgentChoice) => void
  loading: boolean
}) {
  const usable = useMemo(() => providers.filter(providerAvailable), [providers])
  const provider = providers.find((p) => p.id === choice.provider)
  const levels = thinkingOptions(provider, choice.model)
  const level = levels.find((l) => l.id === choice.thinkingId)
  const modes = provider?.modes ?? []

  const { actions, handlers } = useMemo(() => {
    const handlers = new Map<string, () => void>()
    let n = 0
    const act = (title: string, run: () => void, extra: Partial<MenuAction> = {}): MenuAction => {
      const id = `a${n++}`
      handlers.set(id, run)
      return { id, title, ...extra }
    }
    const withModel = (p: Provider, modelId: string | undefined): NewAgentChoice => {
      const base = p.id === choice.provider ? choice : defaultsFor(p)
      const m = p.models.find((x) => x.id === modelId)
      return {
        ...base,
        provider: p.id,
        model: modelId,
        thinkingId: m ? (m.defaultThinking ?? m.thinking[0]?.id) : base.thinkingId,
      }
    }
    const agents: MenuAction[] = usable.map((p) =>
      p.models.length
        ? {
            title: p.label,
            subtitle: p.id === choice.provider ? modelLabel(p, choice.model) : undefined,
            state: p.id === choice.provider ? 'on' : 'off',
            subactions: p.models.map((m) =>
              act(m.label, () => onChange(withModel(p, m.id)), {
                subtitle: m.description || undefined,
                state: p.id === choice.provider && m.id === choice.model ? 'on' : 'off',
              }),
            ),
          }
        : act(p.label, () => onChange(defaultsFor(p)), { state: p.id === choice.provider ? 'on' : 'off' }),
    )
    const actions: MenuAction[] = [{ id: 'agents', title: '', displayInline: true, subactions: agents }]
    if (levels.length > 1) {
      actions.push({
        title: t('Thinking'),
        subtitle: level?.label,
        image: 'brain',
        subactions: levels.map((l) =>
          act(l.label, () => onChange({ ...choice, thinkingId: l.id }), {
            state: l.id === choice.thinkingId ? 'on' : 'off',
          }),
        ),
      })
    }
    if (modes.length > 1) {
      actions.push({
        title: t('Mode'),
        subtitle: modes.find((m) => m.id === choice.modeId)?.label,
        image: 'lock.shield',
        subactions: modes.map((m) =>
          act(m.label, () => onChange({ ...choice, modeId: m.id }), {
            subtitle: m.description || undefined,
            state: m.id === choice.modeId ? 'on' : 'off',
          }),
        ),
      })
    }
    return { actions, handlers }
  }, [usable, choice, levels, level, modes, onChange])

  const label = loading ? t('Loading…') : provider ? modelLabel(provider, choice.model) : t('Unavailable')
  return (
    <MenuView
      title={t('Model')}
      actions={actions}
      onPressAction={({ nativeEvent }) => handlers.get(nativeEvent.event)?.()}
    >
      <View
        className="h-8 max-w-[240px] flex-row items-center gap-1.5 rounded-full bg-secondary px-3"
        accessibilityRole="button"
        accessibilityLabel={t('Model')}
      >
        <Text className="shrink text-sm font-medium text-foreground" numberOfLines={1}>
          {label}
        </Text>
        {!!level && levels.length > 1 && (
          <Text className="text-sm text-muted-foreground" numberOfLines={1}>
            {level.label}
          </Text>
        )}
        <Icon sf="chevron.down" md="expand-more" size={11} color="muted-foreground" weight="semibold" />
      </View>
    </MenuView>
  )
}
