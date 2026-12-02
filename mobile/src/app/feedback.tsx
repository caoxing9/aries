// Reporting an issue from the phone: the Mac app's form (`shell/Feedback.tsx`)
// as a sheet. Submit files it through Aries's relay, no GitHub account
// needed; "Open in GitHub" opens GitHub's new-issue page filled with it.

import * as Haptics from 'expo-haptics'
import { router, useLocalSearchParams } from 'expo-router'
import { useState } from 'react'
import { Linking, Pressable, Switch, Text, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { useCSSVariable } from 'uniwind'
import { type Kind, type Report, issueBody, issueLabel, issueTitle, issueUrl } from '@aries/core/feedback'
import { Icon } from '@/components/Icon'
import { environment, type Filed, fileIssue } from '@/features/feedback/file'
import { Segmented } from '@/features/settings/ui'
import { t, useZh } from '@/lib/i18n'

const INPUT = 'px-4 py-3 text-base text-foreground'

export default function Feedback() {
  useZh()
  // A report started from somewhere (an error): what happened, filled in.
  const params = useLocalSearchParams<{ what?: string }>()
  const primary = useCSSVariable('--color-primary')
  const [kind, setKind] = useState<Kind>('bug')
  const [title, setTitle] = useState('')
  const [what, setWhat] = useState(params.what ?? '')
  const [steps, setSteps] = useState('')
  const [expected, setExpected] = useState('')
  const [withEnv, setWithEnv] = useState(true)
  const [sending, setSending] = useState(false)
  const [filed, setFiled] = useState<Filed | null>(null)

  const empty = !title.trim() && !what.trim()
  const report = (): Report => ({
    title,
    what,
    steps,
    expected,
    environment: withEnv ? environment() : undefined,
  })
  const submit = async () => {
    if (sending || empty) return
    setSending(true)
    setFiled(null)
    const r = report()
    const result = await fileIssue({ title: issueTitle(kind, r), body: issueBody(kind, r), label: issueLabel(kind) })
    setSending(false)
    setFiled(result)
    void Haptics.notificationAsync(
      result.ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    )
  }
  const onGitHub = () => {
    void Linking.openURL(issueUrl(kind, report()))
    router.back()
  }
  const why =
    filed && !filed.ok
      ? filed.reason === 'RateLimited'
        ? t('Too many reports from here just now: try again in a while, or open it in GitHub')
        : filed.reason === 'BadRequest'
          ? t('The report needs a title and what happened, and must not be too long')
          : filed.reason === 'NotConfigured'
            ? t('Submitting from Aries is not set up yet: open it in GitHub')
            : t('It could not be sent now: try again, or open it in GitHub')
      : null

  const area = (value: string, set: (v: string) => void, placeholder: string, height: number) => (
    <TextInput
      value={value}
      onChangeText={set}
      placeholder={placeholder}
      placeholderTextColorClassName="accent-faint"
      multiline
      textAlignVertical="top"
      style={{ minHeight: height }}
      className={INPUT}
    />
  )
  const fields =
    kind === 'bug'
      ? [
          area(what, setWhat, t('What happened'), 96),
          area(steps, setSteps, t('Steps to make it happen again'), 72),
          area(expected, setExpected, t('What you expected'), 56),
        ]
      : kind === 'feature'
        ? [area(what, setWhat, t('What it would do'), 96), area(steps, setSteps, t('Why you want it'), 72)]
        : [area(what, setWhat, t('Your question'), 140)]

  if (filed?.ok) {
    return (
      <View className="flex-1 items-center justify-center gap-4 bg-grouped px-8">
        <Icon sf="checkmark.circle.fill" md="check-circle" size={48} color="success" />
        <Text className="text-center text-base text-foreground">
          {t('Submitted. Thank you! It is a public issue on GitHub now')}
        </Text>
        <View className="mt-2 w-full gap-3">
          <Pressable
            onPress={() => void Linking.openURL(filed.url)}
            className="h-12 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Text className="text-base font-medium text-primary">{t('View the issue')}</Text>
          </Pressable>
          <Pressable
            onPress={() => router.back()}
            className="h-12 items-center justify-center rounded-full bg-primary active:opacity-80"
          >
            <Text className="text-base font-semibold text-primary-foreground">{t('Done')}</Text>
          </Pressable>
        </View>
      </View>
    )
  }

  return (
    <KeyboardAwareScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1 bg-grouped"
      contentContainerClassName="gap-4 p-4 pb-10"
      keyboardShouldPersistTaps="handled"
      bottomOffset={16}
    >
      <Segmented<Kind>
        value={kind}
        onChange={(k) => {
          void Haptics.selectionAsync()
          setKind(k)
        }}
        choices={[
          { id: 'bug', label: t('Bug') },
          { id: 'feature', label: t('Feature') },
          { id: 'question', label: t('Question') },
        ]}
      />
      <View className="overflow-hidden rounded-xl bg-card">
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder={t('Title, in a line')}
          placeholderTextColorClassName="accent-faint"
          returnKeyType="next"
          className={INPUT}
        />
        {fields.map((f, i) => (
          <View key={`${kind}-${i}`}>
            <View className="ml-4 h-px bg-border" />
            {f}
          </View>
        ))}
      </View>
      <View className="flex-row items-center gap-3 rounded-xl bg-card px-4 py-3">
        <Text className="flex-1 text-sm text-muted-foreground">
          {t("Include Aries's and the service's versions and the system (nothing of yours)")}
        </Text>
        <Switch
          value={withEnv}
          onValueChange={setWithEnv}
          trackColor={{ true: typeof primary === 'string' ? primary : undefined }}
        />
      </View>
      {why ? <Text className="px-1 text-sm text-destructive">{why}</Text> : null}
      <Text className="px-1 text-xs leading-4 text-muted-foreground">
        {t("Submitted as a public GitHub issue for Aries's developers: no account needed")}
      </Text>
      <Pressable
        onPress={() => void submit()}
        disabled={empty || sending}
        className={`mt-2 h-12 items-center justify-center rounded-full bg-primary ${empty || sending ? 'opacity-40' : 'active:opacity-80'}`}
      >
        <Text className="text-base font-semibold text-primary-foreground">
          {sending ? t('Sending…') : t('Submit')}
        </Text>
      </Pressable>
      <Pressable
        onPress={onGitHub}
        disabled={empty}
        className={`h-12 items-center justify-center rounded-full bg-secondary ${empty ? 'opacity-40' : 'active:opacity-70'}`}
      >
        <Text className="text-base font-medium text-primary">{t('Open in GitHub')}</Text>
      </Pressable>
    </KeyboardAwareScrollView>
  )
}
