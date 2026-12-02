// A new conversation's draft: where it
// runs (the computer and the workspace, each a row that opens its
// choices), then the composer: the message, the agent and model it runs on
// (with its thinking level and mode) and Send. Sent, the conversation
// takes this screen's place. With no project on the computer yet, it runs
// in a folder of its own, made in Documents/Aries as it is sent.

import { MenuView, type MenuAction } from '@react-native-menu/menu'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Keyboard, Pressable, Text, View } from 'react-native'
import { KeyboardStickyView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller'
import Animated, { useAnimatedStyle } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { Project, Provider, Workspace } from '@aries/core/model'
import { modelLabel, thinkingOptions } from '@aries/core/models'
import { NEW_FOLDER_PARENT, newFolderProject } from '@aries/core/newFolder'
import type { NewAgentChoice } from '@aries/core/session'
import { ChipInput } from '@/components/ChipInput'
import { Icon } from '@/components/Icon'
import {
  AttachButton,
  Chips,
  ComposerBar,
  FIELD,
  restingBottom,
  SendButton,
  useCanSend,
} from '@/features/chat/Composer'
import { clearAttachments, firstMessage, NEW_DRAFT, setDraft } from '@/features/chat/store'
import { session, useApp } from '@/lib/app'
import { switchHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { createInProject, initialChoice, loadLastChoice, rememberChoice, useDraftChoice, useLastChoice } from './store'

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
  const choice = useDraftChoice((s) => s.choice)
  const touched = useDraftChoice((s) => s.touched)
  const [busy, setBusy] = useState(false)
  useEffect(loadLastChoice, [])
  // Each draft starts from the last choice, picked again by hand on the sheet.
  useEffect(() => {
    useDraftChoice.setState({ choice: initialChoice(providers, last), touched: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as the draft opens
  }, [])
  // The agents come after the screen (or the last choice is read late): chosen then.
  useEffect(() => {
    if (!touched && providers.length) useDraftChoice.setState({ choice: initialChoice(providers, last) })
  }, [providers, last, touched])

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
      <KeyboardStickyView offset={{ closed: 0, opened: restingBottom(insets.bottom) - 8 }}>
        <View className="gap-2" style={{ paddingBottom: restingBottom(insets.bottom) }}>
          {/* The field's edges, 28 in from the screen's as Messages': the rows over it line up with them. */}
          <View className="gap-2 px-7">
            <ComputerRow />
            <WorkspaceRow
              current={workspace?.id}
              icon={workspace?.branch ? 'branch' : 'folder'}
              value={placeName}
              onPick={onPickWorkspace}
              onMore={onChangePlace}
            />
            <Chips chatKey={contextKey} />
          </View>
          <ComposerBar
            attach={
              <AttachButton
                chatKey={NEW_DRAFT}
                model={{
                  current: modelChip(providers, choice),
                  open: () => {
                    Keyboard.dismiss()
                    router.push('/new-options')
                  },
                }}
              />
            }
            field={
              <ChipInput
                chatKey={NEW_DRAFT}
                placeholder={t('What should the agent do?')}
                minHeight={FIELD}
                maxHeight={192}
                insetX={14}
                insetY={(FIELD - 22) / 2}
                autoFocus
              />
            }
            trailing={<SendButton onPress={send} enabled={canSend} busy={busy} />}
          />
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

/** The agent's model and thinking level, as the + menu's model row says them. */
function modelChip(providers: Provider[], choice: NewAgentChoice): string {
  const provider = providers.find((p) => p.id === choice.provider)
  if (!provider) return ''
  const level = thinkingOptions(provider, choice.model).find((l) => l.id === choice.thinkingId)?.label
  return [modelLabel(provider, choice.model), level].filter(Boolean).join(' · ')
}
