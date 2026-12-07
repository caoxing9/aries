// A name asked for in a dialog: iOS's own alert with its text field
// (`Alert.prompt`), and on Android, which has no such alert (the call does
// nothing there), a dialog of ours in Material's shape. `NamePromptHost` is
// mounted once on the screen that asks.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { Alert, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native'
import { t } from '@/lib/i18n'
import { useColors } from '@/lib/theme'

type Ask = { title: string; initial: string; done: (name: string) => void }

let asking: Ask | null = null
const listeners = new Set<() => void>()
const set = (next: Ask | null) => {
  asking = next
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

/** Asks for a name, `initial` filled in; `done` gets what was typed, trimmed and not empty. */
export function promptName(title: string, initial: string, done: (name: string) => void): void {
  if (Platform.OS === 'ios') {
    Alert.prompt(title, undefined, (name) => name.trim() && done(name.trim()), 'plain-text', initial)
    return
  }
  set({ title, initial, done })
}

// The hosts mounted, the latest last: a conversation opened over another has one each, and only the top
// one shows the dialog (two would stack two over each other).
const hosts: object[] = []

/** Android's dialog for `promptName`: nothing on iOS, whose alert is the system's. */
export function NamePromptHost() {
  const [me] = useState(() => ({}))
  useEffect(() => {
    hosts.push(me)
    return () => void hosts.splice(hosts.indexOf(me), 1)
  }, [me])
  const shown = useSyncExternalStore(subscribe, () => asking)
  const ask = hosts[hosts.length - 1] === me ? shown : null
  const c = useColors()
  const [value, setValue] = useState('')
  useEffect(() => {
    if (ask) setValue(ask.initial)
  }, [ask])
  if (Platform.OS === 'ios') return null
  const close = () => set(null)
  const save = () => {
    const name = value.trim()
    close()
    if (name && ask) ask.done(name)
  }
  return (
    <Modal visible={!!ask} transparent animationType="fade" onRequestClose={close}>
      <View className="flex-1 items-center justify-center bg-black/40 px-8">
        <View className="w-full max-w-[400px] rounded-[28px] bg-card px-6 pt-6 pb-3" style={{ elevation: 6 }}>
          <Text className="mb-4 text-xl text-foreground">{ask?.title}</Text>
          <TextInput
            value={value}
            onChangeText={setValue}
            autoFocus
            selectTextOnFocus
            returnKeyType="done"
            onSubmitEditing={save}
            cursorColor={c.primary}
            selectionColor={c.primary}
            className="rounded-lg border border-primary px-3 py-2.5 text-base text-foreground"
          />
          <View className="mt-4 flex-row justify-end gap-2">
            <Pressable
              onPress={close}
              android_ripple={{ color: c.border }}
              className="h-10 justify-center overflow-hidden rounded-full px-3"
            >
              <Text className="text-sm font-medium text-primary">{t('Cancel')}</Text>
            </Pressable>
            <Pressable
              onPress={save}
              android_ripple={{ color: c.border }}
              className="h-10 justify-center overflow-hidden rounded-full px-3"
            >
              <Text className="text-sm font-medium text-primary">{t('Save')}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}
