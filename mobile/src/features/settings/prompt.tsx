// A name asked for in a small dialog. iOS asks with the system's own
// (Alert.prompt); Android has none, so there the dialog is drawn here: a
// title, the field with the name as it is, Cancel and Save.

import { useState } from 'react'
import { Alert, KeyboardAvoidingView, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native'
import { t } from '@/lib/i18n'

interface Ask {
  title: string
  value: string
  onSave: (name: string) => void
}

/**
 * `ask` opens the prompt; `dialog` is rendered somewhere in the screen (nothing on iOS, where the
 * system's alert asks instead).
 */
export function useNamePrompt(): { ask: (a: Ask) => void; dialog: React.ReactNode } {
  const [open, setOpen] = useState<Ask | null>(null)
  const [text, setText] = useState('')
  const ask = (a: Ask) => {
    if (Platform.OS === 'ios') {
      Alert.prompt(a.title, undefined, a.onSave, 'plain-text', a.value)
      return
    }
    setText(a.value)
    setOpen(a)
  }
  const close = () => setOpen(null)
  const save = () => {
    open?.onSave(text)
    close()
  }
  const dialog =
    Platform.OS === 'ios' ? null : (
      <Modal
        visible={!!open}
        transparent
        animationType="fade"
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={close}
      >
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
          {/* The scrim: a press outside the card cancels, as a system dialog's does. */}
          <Pressable onPress={close} className="flex-1 items-center justify-center bg-black/50 px-8">
            <Pressable onPress={() => {}} className="w-full max-w-[400px] gap-4 rounded-3xl bg-card p-6">
              <Text className="text-lg font-semibold text-foreground">{open?.title ?? ''}</Text>
              <TextInput
                value={text}
                onChangeText={setText}
                autoFocus
                selectTextOnFocus
                returnKeyType="done"
                onSubmitEditing={save}
                className="rounded-xl bg-secondary px-3 py-3 text-base text-foreground"
              />
              <View className="flex-row justify-end gap-2">
                <Pressable
                  onPress={close}
                  accessibilityRole="button"
                  android_ripple={{ borderless: false }}
                  className="overflow-hidden rounded-full px-4 py-2.5"
                >
                  <Text className="text-base font-medium text-primary">{t('Cancel')}</Text>
                </Pressable>
                <Pressable
                  onPress={save}
                  accessibilityRole="button"
                  android_ripple={{ borderless: false }}
                  className="overflow-hidden rounded-full px-4 py-2.5"
                >
                  <Text className="text-base font-semibold text-primary">{t('Save')}</Text>
                </Pressable>
              </View>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    )
  return { ask, dialog }
}
