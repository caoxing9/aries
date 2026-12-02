// The composer's microphone: what is said written into the draft as it is
// heard, after what was typed; tapped again (or silent long enough), it stops.
// The system's own recognizer (expo-speech-recognition), in the app's language.

import * as Haptics from 'expo-haptics'
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition'
import { useRef, useState } from 'react'
import { Linking, Pressable } from 'react-native'
import { Icon } from '@/components/Icon'
import { isZh, t } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { setDraft, useChat } from './store'

/** One recognizer for the app: the composer that started it is the one written into. */
let owner: string | null = null

/** Stopped where the draft is sent: what is still heard is not written into the empty box. */
export function stopDictation(): void {
  if (!owner) return
  owner = null
  ExpoSpeechRecognitionModule.abort()
}

export function MicButton({ chatKey }: { chatKey: string }) {
  const [on, setOn] = useState(false)
  const base = useRef('')

  useSpeechRecognitionEvent('result', (e) => {
    if (owner !== chatKey) return
    const said = e.results[0]?.transcript?.trim()
    if (!said) return
    const head = base.current
    const sep = !head || /\s$/.test(head) || isZh() ? '' : ' '
    const next = head + sep + said
    setDraft(chatKey, next, next.length)
  })
  useSpeechRecognitionEvent('end', () => {
    if (owner === chatKey) owner = null
    setOn(false)
  })
  useSpeechRecognitionEvent('error', (e) => {
    if (owner !== chatKey) return
    if (e.error === 'aborted' || e.error === 'no-speech') return
    notify(`${t('Dictate')}: ${e.message || e.error}`, 'error')
  })

  const toggle = async () => {
    void Haptics.selectionAsync()
    if (on) {
      ExpoSpeechRecognitionModule.stop()
      return
    }
    const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync()
    if (!permission.granted) {
      if (!permission.canAskAgain) void Linking.openSettings()
      return
    }
    base.current = useChat.getState().drafts[chatKey] ?? ''
    owner = chatKey
    setOn(true)
    ExpoSpeechRecognitionModule.start({
      lang: isZh() ? 'zh-CN' : 'en-US',
      interimResults: true,
      continuous: true,
      addsPunctuation: true,
    })
  }

  return (
    <Pressable
      onPress={() => void toggle()}
      accessibilityRole="button"
      accessibilityLabel={on ? t('Stop dictating') : t('Dictate')}
      hitSlop={4}
      className={`size-9 items-center justify-center rounded-full ${on ? 'bg-primary/15' : 'active:bg-accent'}`}
    >
      <Icon
        sf={on ? 'waveform' : 'mic'}
        md={on ? 'graphic-eq' : 'mic-none'}
        size={20}
        color={on ? 'primary' : 'foreground'}
      />
    </Pressable>
  )
}
