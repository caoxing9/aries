import * as Application from 'expo-application'
import Constants from 'expo-constants'
import * as Haptics from '@/lib/haptics'
import { Image } from 'expo-image'
import { Stack, router } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Pressable, ScrollView, Text, View } from 'react-native'
import { formatChildName, SUBTASK_NAME_PRESETS } from '@aries/core/subagents'
import { fileSize } from '@aries/core/text'
import { Latency, LinkDot } from '@/components/LinkDot'
import { withHostChip } from '@/components/TabStack'
import { AgentsCard } from '@/features/settings/agents'
import { DictationSection } from '@/features/settings/dictation'
import { type Kept, cacheUsage, clearCache, clearSentPictures, sentPicturesUsage } from '@/features/settings/storage'
import {
  DEFAULT_TEXT_SIZE,
  MAX_TEXT_SIZE,
  MIN_TEXT_SIZE,
  setAppearance,
  setConnectPrefer,
  setLanguage,
  setPush,
  setPushEvent,
  setSendBehavior,
  setShowCompletedSubtasks,
  setSounds,
  setSubtaskNameFormat,
  setSubtaskSortOrder,
  setTextSize,
  setToolDisplay,
  setTurnDuration,
  useSettings,
} from '@/features/settings/store'
import { promptName } from '@/components/NamePrompt'
import { ChoiceRow, Row, RowButton, Section, Stepper, SwitchRow } from '@/features/settings/ui'
import {
  APP_ICONS,
  APP_ICON_THUMBS,
  type AppIconId,
  canChangeAppIcon,
  changeAppIcon,
  currentAppIcon,
} from '@/lib/appIcon'
import { useActive } from '@/lib/app'
import { useLink } from '@/lib/link'
import { currentHost, removeHost, renameHost, useHosts } from '@/lib/hosts'
import { t, tf, useZh } from '@/lib/i18n'
import { liveActivitySupported } from '../../../../modules/aries-live-activity'
import { notify } from '@/lib/notice'
import { hasSounds, playSound } from '@/lib/sounds'

export default function Settings() {
  useZh()
  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen options={{ title: t('Settings'), ...withHostChip() }} />
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerClassName="pb-32">
        <View className="pt-2">
          <AppearanceSection />
          <TextSection />
          <SendingSection />
          <DictationSection />
          <NotificationsSection />
          <StorageSection />
          <Section>
            <Row
              title={t('Experimental features')}
              icon={{ sf: 'flask', md: 'science' }}
              onPress={() => router.push('/settings/experiments')}
              chevron
            />
          </Section>
          <ComputerSection />
          <Text className="px-8 pb-1.5 text-xs font-medium text-muted-foreground uppercase">{t('Coding agents')}</Text>
          <AgentsCard />
          <FeedbackSection />
          <AboutSection />
        </View>
      </ScrollView>
    </View>
  )
}

function AppearanceSection() {
  const appearance = useSettings((s) => s.appearance)
  return (
    <Section title={t('Appearance')}>
      <ChoiceRow
        title={t('Theme')}
        hint={t("System follows this device's appearance")}
        value={appearance}
        onChange={setAppearance}
        choices={[
          { id: 'system', label: t('System') },
          { id: 'light', label: t('Light') },
          { id: 'dark', label: t('Dark') },
        ]}
      />
      {canChangeAppIcon() ? <AppIconRow /> : null}
    </Section>
  )
}

function AppIconRow() {
  const [current, setCurrent] = useState<AppIconId>(currentAppIcon)
  const pick = (id: AppIconId) => {
    if (id === current) return
    void Haptics.selectionAsync()
    const before = current
    setCurrent(id)
    changeAppIcon(id).then(setCurrent, (error: Error) => {
      setCurrent(before)
      notify(`${t('Could not change the icon')}: ${error.message}`, 'error')
    })
  }
  return (
    <View className="gap-3 py-3">
      <View className="gap-0.5 px-4">
        <Text className="text-base text-foreground">{t('App icon')}</Text>
        <Text className="text-xs leading-4 text-muted-foreground">
          {t('Another icon on the Home Screen; what shows while Aries works follows it')}
        </Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-3 px-4">
        {APP_ICONS.map((icon) => {
          const on = icon.id === current
          return (
            <Pressable
              key={icon.id}
              onPress={() => pick(icon.id)}
              className="items-center gap-1.5"
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              accessibilityLabel={t(icon.name)}
            >
              <View className={`rounded-[18px] border-2 p-0.5 ${on ? 'border-primary' : 'border-transparent'}`}>
                <Image source={APP_ICON_THUMBS[icon.id]} style={{ width: 56, height: 56, borderRadius: 13 }} />
              </View>
              <Text className={`text-xs ${on ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}>
                {t(icon.name)}
              </Text>
            </Pressable>
          )
        })}
      </ScrollView>
    </View>
  )
}

function TextSection() {
  const lang = useSettings((s) => s.lang)
  const size = useSettings((s) => s.textSize)
  return (
    <Section title={t('Text')}>
      <ChoiceRow
        title={t('Language')}
        hint={t("The language of Aries's interface")}
        value={lang}
        onChange={setLanguage}
        choices={[
          { id: 'auto', label: t('System') },
          { id: 'en', label: 'English' },
          { id: 'zh', label: '中文' },
        ]}
      />
      <Row title={t('Text size')} hint={t("The size of the interface's text, in points")}>
        <Stepper
          value={String(size)}
          canMinus={size > MIN_TEXT_SIZE}
          canPlus={size < MAX_TEXT_SIZE}
          onMinus={() => setTextSize(size - 1)}
          onPlus={() => setTextSize(size + 1)}
          onReset={size !== DEFAULT_TEXT_SIZE ? () => setTextSize(DEFAULT_TEXT_SIZE) : undefined}
          labels={{ minus: t('Smaller'), plus: t('Larger'), reset: t('Back to the default size') }}
        />
      </Row>
    </Section>
  )
}

function SendingSection() {
  const tools = useSettings((s) => s.toolDisplay)
  const turnDuration = useSettings((s) => s.turnDuration)
  const behavior = useSettings((s) => s.sendBehavior)
  const showCompletedSubtasks = useSettings((s) => s.showCompletedSubtasks)
  const subtaskSortOrder = useSettings((s) => s.subtaskSortOrder)
  const subtaskNameFormat = useSettings((s) => s.subtaskNameFormat)
  const sounds = useSettings((s) => s.sounds)
  return (
    <Section title={t('Sending')}>
      <ChoiceRow
        title={t('Tool calls')}
        hint={t('Quiet: what the agent says in full, each run of steps one line. Full: each step as it happens')}
        value={tools}
        onChange={setToolDisplay}
        choices={[
          { id: 'quiet', label: t('Quiet') },
          { id: 'stream', label: t('Full') },
        ]}
      />
      <ChoiceRow
        title={t('Turn duration')}
        hint={t("Where a turn's duration and trace appear")}
        value={turnDuration}
        onChange={setTurnDuration}
        choices={[
          { id: 'bottom-left', label: t('Bottom left') },
          { id: 'bottom-right', label: t('Bottom right') },
          { id: 'top-left', label: t('Top left') },
          { id: 'top-right', label: t('Top right') },
          { id: 'off', label: t('Hidden') },
        ]}
      />
      <ChoiceRow
        title={t('While an agent is running')}
        hint={t('What sending a message does')}
        value={behavior}
        onChange={setSendBehavior}
        choices={[
          { id: 'steer', label: t('Steer'), subtitle: t('Adds it to the running turn') },
          { id: 'interrupt', label: t('Interrupt'), subtitle: t('Stops the turn and starts a new one with it') },
          { id: 'queue', label: t('Queue'), subtitle: t('Holds it until the turn ends') },
        ]}
      />
      <SwitchRow
        title={t('Show completed sub-agents')}
        hint={t('Keep completed sub-agents visible in the conversation bar. Turn off to auto-hide them once finished')}
        value={showCompletedSubtasks}
        onChange={setShowCompletedSubtasks}
      />
      <ChoiceRow
        title={t('Sub-agent order')}
        hint={t('Order sub-agents from newest to oldest or oldest to newest')}
        value={subtaskSortOrder}
        onChange={setSubtaskSortOrder}
        choices={[
          { id: 'asc', label: t('Ascending') },
          { id: 'desc', label: t('Descending') },
        ]}
      />
      <ChoiceRow
        title={t('Sub-agent naming')}
        hint={t('Choose how sub-agents are named in the conversation bar and overview')}
        value={subtaskNameFormat}
        onChange={setSubtaskNameFormat}
        choices={SUBTASK_NAME_PRESETS.map((p) => ({
          id: p.template,
          label: t(p.labelKey),
          subtitle: formatChildName(
            { seq: 1, roleKey: 'Review', agentRoleName: 'reviewer', rawTitle: 'Auth flow', providerLabel: 'Codex' },
            p.template,
            t,
          ),
        }))}
      />
      {hasSounds ? (
        <SwitchRow
          title={t('Sounds')}
          hint={t(
            'A short sound as a message is sent and as dictation begins and ends; none while the phone is silenced',
          )}
          value={sounds}
          onChange={(on) => {
            setSounds(on)
            if (on) playSound('sent')
          }}
        />
      ) : null}
    </Section>
  )
}

function NotificationsSection() {
  const push = useSettings((s) => s.push)
  const off = !push.on
  return (
    <Section title={t('Notifications')}>
      <SwitchRow
        title={t('Push notifications')}
        hint={t('When an agent waits for you or finishes; an Apple Watch shows them too')}
        value={push.on}
        onChange={(on) => setPush({ on })}
      />
      <SwitchRow
        title={t('Hide content')}
        hint={t('Notifications say only that something needs you, not what')}
        value={push.hide}
        onChange={(hide) => setPush({ hide })}
        disabled={off}
      />
      {liveActivitySupported() ? (
        <SwitchRow
          title={t('Live Activity')}
          hint={t('What your agents are doing, on the Lock Screen and in the Dynamic Island')}
          value={push.live}
          onChange={(live) => setPush({ live })}
          disabled={off}
        />
      ) : null}
      <SwitchRow
        title={t('Turn finished')}
        hint={t('An agent finished its turn while you were away from the computer')}
        value={push.events.finished}
        onChange={(on) => setPushEvent('finished', on)}
        disabled={off}
      />
      <SwitchRow
        title={t('Subtask finished')}
        hint={t('A subtask that waits for your review finished its turn')}
        value={push.events.finished && push.events.workers}
        onChange={(on) => setPushEvent('workers', on)}
        disabled={off || !push.events.finished}
      />
      <SwitchRow
        title={t('Approvals')}
        hint={t('An agent waits for your approval: answer it from the notification')}
        value={push.events.permission}
        onChange={(on) => setPushEvent('permission', on)}
        disabled={off}
      />
      <SwitchRow
        title={t('Questions and errors')}
        hint={t('An agent asks you something, or its turn failed')}
        value={push.events.attention}
        onChange={(on) => setPushEvent('attention', on)}
        disabled={off}
      />
      <SwitchRow
        title={t('Plan limits')}
        hint={t("A plan's limit passes 80% and 95%")}
        value={push.events.usage}
        onChange={(on) => setPushEvent('usage', on)}
        disabled={off}
      />
    </Section>
  )
}

function StorageSection() {
  const [pictures, setPictures] = useState<Kept | null>(null)
  const [copies, setCopies] = useState<Kept | null>(null)
  const measure = useCallback(() => {
    void sentPicturesUsage().then(setPictures, () => setPictures(null))
    void cacheUsage().then(setCopies, () => setCopies(null))
  }, [])
  useEffect(measure, [measure])
  const clear = (what: () => Promise<void>) => () => {
    void what().then(
      () => {
        measure()
        notify('Cleared')
      },
      (error: Error) => notify(`Could not clear: ${error.message}`, 'error'),
    )
  }
  return (
    <Section title={t('Storage')}>
      <Row
        title={t('Sent pictures')}
        hint={
          !pictures?.count
            ? t('Nothing kept yet')
            : tf('{} messages · {} on this device', pictures.count, fileSize(pictures.bytes))
        }
      >
        <RowButton label={t('Clear')} onPress={clear(clearSentPictures)} />
      </Row>
      <Row
        title={t('Offline copies')}
        hint={
          !copies?.bytes
            ? t('Nothing kept yet')
            : tf('Lists and recent conversations, shown before the computer answers · {}', fileSize(copies.bytes))
        }
      >
        <RowButton label={t('Clear')} onPress={clear(clearCache)} />
      </Row>
    </Section>
  )
}

function ComputerSection() {
  const link = useLink()
  const conn = link.conn
  useHosts((s) => s.hosts)
  useHosts((s) => s.current)
  const prefer = useSettings((s) => s.connectPrefer)
  const host = currentHost()
  if (!host) return null
  const how = link.detail ? `${link.label} · ${link.detail}` : link.label
  const rename = () => promptName(t('Rename this computer'), host.name, (name) => renameHost(host.id, name))
  const forget = () =>
    Alert.alert(tf('Forget {}?', host.name), t('Pair it again to use it from this phone.'), [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Forget'), style: 'destructive', onPress: () => removeHost(host.id) },
    ])
  return (
    <>
      <Section title={t('Computer')}>
        <Row title={conn.status === 'open' && !host.named ? conn.hostname : host.name} hint={how}>
          {link.latencyMs !== undefined ? <Latency ms={link.latencyMs} /> : <LinkDot link={link} />}
        </Row>
        <ChoiceRow
          title={t('Away from its network, try first')}
          hint={t('Peer to peer goes directly when the two can punch through; the relay goes through its relay server')}
          value={prefer}
          onChange={(value) => {
            if (value === prefer) return
            setConnectPrefer(value)
            if (conn.status !== 'open' || conn.via !== 'lan') useActive.getState().session?.client.reconnect()
          }}
          choices={[
            { id: 'p2p', label: t('Peer to peer'), subtitle: t('Directly when it can punch through, else its relay') },
            { id: 'relay', label: t('Relay'), subtitle: t("Through the computer's relay server") },
          ]}
        />
        <Row title={t('Service version')} hint={t('The Aries service this app talks to')}>
          <Text selectable className="font-mono text-sm text-muted-foreground">
            {conn.status === 'open' && conn.version ? conn.version : '—'}
          </Text>
        </Row>
        <Row title={t('Name')} hint={host.name}>
          <RowButton label={t('Rename')} onPress={rename} />
        </Row>
        <Row title={t('Forget this computer')} hint={t('Pair it again from its QR code')}>
          <RowButton label={t('Forget')} danger onPress={forget} />
        </Row>
      </Section>
    </>
  )
}

function FeedbackSection() {
  return (
    <Section title={t('Feedback')} footer={t("Bugs, ideas and questions go to Aries's developers")}>
      <Row
        title={t('Report an issue')}
        icon={{ sf: 'exclamationmark.bubble', md: 'feedback' }}
        chevron
        onPress={() => router.push('/feedback')}
      />
    </Section>
  )
}

function AboutSection() {
  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '—'
  const build = Application.nativeBuildVersion
  return (
    <Section footer={t("The computer's own settings are in Aries on the computer")}>
      <Row title={t('Version')}>
        <Text selectable className="font-mono text-sm text-muted-foreground">
          {build && build !== version ? `${version} (${build})` : version}
        </Text>
      </Row>
    </Section>
  )
}
