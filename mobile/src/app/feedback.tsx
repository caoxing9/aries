// Reporting an issue from the phone: the Mac app's form (`shell/Feedback.tsx`)
// as a sheet, screenshots from the library attached. Submit files it through
// Aries's relay, no GitHub account needed, the screenshots kept by the relay
// and linked; "Open in GitHub" opens GitHub's new-issue page filled with it.

import { File } from 'expo-file-system'
import * as Haptics from '@/lib/haptics'
import { Image } from 'expo-image'
import * as ImagePicker from 'expo-image-picker'
import { router, useLocalSearchParams } from 'expo-router'
import { useRef, useState } from 'react'
import { Linking, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { useCSSVariable } from 'uniwind'
import {
  ATTACHMENT_MAX,
  ATTACHMENTS_MAX,
  attachmentRefusal,
  issueBody,
  issueLabel,
  issueTitle,
  issueUrl,
  type Kind,
  type Report,
} from '@aries/core/feedback'
import { fileSize } from '@aries/core/text'
import { Icon } from '@/components/Icon'
import { environment, type Filed, fileIssue } from '@/features/feedback/file'
import { Segmented } from '@/features/settings/ui'
import { t, tf, useZh } from '@/lib/i18n'

const INPUT = 'px-4 py-3 text-base text-foreground'

/** A screenshot attached: where it is on the phone, for its thumbnail, and its bytes. */
interface Shot {
  uri: string
  name: string
  bytes: Uint8Array
}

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
  const [shots, setShots] = useState<Shot[]>([])
  const [refused, setRefused] = useState<string | null>(null)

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
    const result = await fileIssue({
      title: issueTitle(kind, r),
      body: issueBody(kind, r),
      label: issueLabel(kind),
      attachments: shots.map((s) => ({ name: s.name, bytes: s.bytes })),
    })
    setSending(false)
    setFiled(result)
    void Haptics.notificationAsync(
      result.ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    )
  }
  const addShots = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      // JPEG, which the relay takes (not HEIC), and smaller.
      quality: 0.9,
      allowsMultipleSelection: true,
      selectionLimit: Math.max(1, ATTACHMENTS_MAX - shots.length),
    })
    if (result.canceled) return
    let kept = shots
    let refusal: string | null = null
    for (const asset of result.assets) {
      try {
        const bytes = new Uint8Array(await new File(asset.uri).arrayBuffer())
        const mime = asset.mimeType ?? 'image/jpeg'
        const name = asset.fileName ?? `screenshot.${mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'jpg'}`
        const why = attachmentRefusal(
          kept.map((s) => ({ size: s.bytes.byteLength })),
          { name, type: mime, size: bytes.byteLength },
        )
        if (why) {
          refusal =
            why === 'size'
              ? tf('{} is larger than {}', name, fileSize(ATTACHMENT_MAX))
              : why === 'kind'
                ? tf('{} cannot be attached: only images, videos and text', name)
                : tf('At most {} files', ATTACHMENTS_MAX)
          continue
        }
        kept = [...kept, { uri: asset.uri, name, bytes }]
      } catch {}
    }
    setShots(kept)
    setRefused(refusal)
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

  // The title's Next key goes on to the first field under it ("what happened").
  const firstArea = useRef<React.ComponentRef<typeof TextInput>>(null)
  const area = (value: string, set: (v: string) => void, placeholder: string, height: number, first = false) => (
    <TextInput
      ref={first ? firstArea : undefined}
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
          area(what, setWhat, t('What happened'), 96, true),
          area(steps, setSteps, t('Steps to make it happen again'), 72),
          area(expected, setExpected, t('What you expected'), 56),
        ]
      : kind === 'feature'
        ? [area(what, setWhat, t('What it would do'), 96, true), area(steps, setSteps, t('Why you want it'), 72)]
        : [area(what, setWhat, t('Your question'), 140, true)]

  if (filed?.ok) {
    return (
      <View className="flex-1 items-center justify-center gap-4 bg-grouped px-8">
        <Icon sf="checkmark.circle.fill" md="check-circle" size={48} color="success" />
        <Text className="text-center text-base text-foreground">
          {t('Submitted. Thank you! It is a public issue on GitHub now')}
        </Text>
        {filed.withoutAttachments ? (
          <Text className="text-center text-sm text-muted-foreground">
            {t('The files did not go with it: add them on the issue’s page')}
          </Text>
        ) : null}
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
      contentContainerClassName="gap-4 px-4 pt-6 pb-10"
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
          submitBehavior="submit"
          onSubmitEditing={() => firstArea.current?.focus()}
          className={INPUT}
        />
        {fields.map((f, i) => (
          <View key={`${kind}-${i}`}>
            <View className="ml-4 h-px bg-border" />
            {f}
          </View>
        ))}
      </View>
      <View className="gap-3 rounded-xl bg-card px-4 py-3">
        {shots.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2">
            {shots.map((s, i) => (
              <View key={s.uri}>
                <Image source={{ uri: s.uri }} contentFit="cover" style={{ width: 64, height: 64, borderRadius: 8 }} />
                <Pressable
                  onPress={() => {
                    setShots(shots.filter((_, j) => j !== i))
                    setRefused(null)
                  }}
                  hitSlop={8}
                  accessibilityLabel={tf('Remove {}', s.name)}
                  className="absolute top-1 right-1 size-5 items-center justify-center rounded-full bg-black/60"
                >
                  <Icon sf="xmark" md="close" size={10} color="white" weight="semibold" />
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : null}
        <Pressable
          onPress={() => void addShots()}
          disabled={shots.length >= ATTACHMENTS_MAX}
          className={`flex-row items-center gap-2 ${shots.length >= ATTACHMENTS_MAX ? 'opacity-40' : 'active:opacity-60'}`}
        >
          <Icon sf="photo.on.rectangle" md="add-photo-alternate" size={18} color="primary" />
          <Text className="text-base text-primary">{t('Add screenshots')}</Text>
        </Pressable>
      </View>
      {refused ? <Text className="px-1 text-sm text-destructive">{refused}</Text> : null}
      <View className="flex-row items-center gap-3 rounded-xl bg-card px-4 py-3">
        <Text className="flex-1 text-sm text-muted-foreground">
          {t("Include Aries's and the service's versions and the system (nothing of yours)")}
        </Text>
        <Switch
          value={withEnv}
          onValueChange={setWithEnv}
          trackColor={{ true: typeof primary === 'string' ? primary : undefined }}
          // Android tints an on switch's thumb with the theme's accent, not the track's colour: white on it instead.
          thumbColor={Platform.OS === 'android' && withEnv ? '#ffffff' : undefined}
        />
      </View>
      {why ? <Text className="px-1 text-sm text-destructive">{why}</Text> : null}
      <Text className="px-1 text-xs leading-4 text-muted-foreground">
        {t("Submitted as a public GitHub issue for Aries's developers: no account needed")}
      </Text>
      {shots.length > 0 ? (
        <Text className="px-1 text-xs leading-4 text-muted-foreground">
          {t('Open in GitHub leaves the files behind: drop them on its page again')}
        </Text>
      ) : null}
      <Pressable
        onPress={() => void submit()}
        disabled={empty || sending}
        className={`mt-2 h-12 items-center justify-center rounded-full bg-primary ${empty || sending ? 'opacity-40' : 'active:opacity-80'}`}
      >
        <Text className="text-base font-semibold text-primary-foreground">{sending ? t('Sending…') : t('Submit')}</Text>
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
