// Pairing by hand: a pairing link pasted (the Mac app's Copy link), or an
// address with the service's password (`direct`).

import * as Clipboard from 'expo-clipboard'
import { router, useLocalSearchParams } from 'expo-router'
import { useRef, useState } from 'react'
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { parsePairingLink } from '@aries/bridge/links'
import { addHost } from '@/lib/hosts'
import { t, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View className="gap-1.5">
      <Text className="px-1 text-xs font-medium text-muted-foreground">{label}</Text>
      {children}
    </View>
  )
}

const INPUT = 'rounded-xl bg-secondary px-3 py-3 text-base text-foreground'

export default function Pair() {
  useZh()
  const direct = useLocalSearchParams<{ direct?: string }>().direct === '1'
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  // The keyboard's action key walks the fields (address, password, name) and on the last connects.
  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null)
  const nameRef = useRef<React.ComponentRef<typeof TextInput>>(null)
  const valid = direct ? /\S/.test(url) : parsePairingLink(url.trim())?.use === 'all'
  const save = () => {
    if (!valid) return
    addHost(url.trim(), direct ? password : undefined, name)
    notify('Paired')
    router.dismissAll()
  }
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-4 px-5 pt-6 pb-5"
      keyboardShouldPersistTaps="handled"
    >
      <Field label={direct ? t('Address') : t('Pairing link')}>
        <View className="flex-row items-center gap-2">
          <TextInput
            value={url}
            onChangeText={setUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="next"
            submitBehavior="submit"
            onSubmitEditing={() => (direct ? passwordRef : nameRef).current?.focus()}
            placeholder={direct ? '192.168.1.5:6767' : 'aries://pair?…'}
            placeholderTextColorClassName="accent-faint"
            className={`${INPUT} flex-1`}
          />
          <Pressable
            onPress={async () => setUrl((await Clipboard.getStringAsync()).trim())}
            className="rounded-xl bg-secondary px-3 py-3 active:opacity-70"
          >
            <Text className="text-base font-medium text-primary">{t('Paste')}</Text>
          </Pressable>
        </View>
        {!direct && url.trim() !== '' && !valid && (
          <Text className="px-1 text-xs text-destructive">{t("That isn't a Aries pairing code")}</Text>
        )}
      </Field>
      {direct && (
        <Field label={t('Password')}>
          <TextInput
            ref={passwordRef}
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            returnKeyType="next"
            submitBehavior="submit"
            onSubmitEditing={() => nameRef.current?.focus()}
            className={INPUT}
          />
        </Field>
      )}
      <Field label={t('Name')}>
        <TextInput
          ref={nameRef}
          value={name}
          onChangeText={setName}
          returnKeyType="go"
          onSubmitEditing={save}
          placeholder={t('My computer')}
          placeholderTextColorClassName="accent-faint"
          className={INPUT}
        />
      </Field>
      <Pressable
        onPress={save}
        disabled={!valid}
        className={`mt-2 h-12 items-center justify-center rounded-full bg-primary ${valid ? 'active:opacity-80' : 'opacity-40'}`}
      >
        <Text className="text-base font-semibold text-primary-foreground">{t('Connect')}</Text>
      </Pressable>
    </ScrollView>
  )
}
