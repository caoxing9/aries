// expo-haptics' calls, with Android's own feel. On Android `selectionAsync`,
// `impactAsync` and `notificationAsync` run the vibrator through a waveform
// (a buzz, and silent where the motor can't play it); the view's haptic
// feedback constants are what the system's own controls play, tuned per
// device. Same names as expo-haptics, so a call site only changes its import.

import * as Haptics from 'expo-haptics'
import { AndroidHaptics, ImpactFeedbackStyle, NotificationFeedbackType } from 'expo-haptics'
import { Platform } from 'react-native'

export { ImpactFeedbackStyle, NotificationFeedbackType }

const ANDROID = Platform.OS === 'android'
/** Android's API level (CONFIRM and REJECT came in 30). */
const API = ANDROID ? Number(Platform.Version) : 0

function play(type: AndroidHaptics): Promise<void> {
  return Haptics.performAndroidHapticsAsync(type).catch(() => undefined)
}

/** A choice registered: Android's clock tick, the light tick its pickers play. */
export function selectionAsync(): Promise<void> {
  return ANDROID ? play(AndroidHaptics.Clock_Tick) : Haptics.selectionAsync()
}

/** A press landing: a context click when light, a long press's thud when heavier. */
export function impactAsync(style: ImpactFeedbackStyle = ImpactFeedbackStyle.Medium): Promise<void> {
  if (!ANDROID) return Haptics.impactAsync(style)
  const light = style === ImpactFeedbackStyle.Light || style === ImpactFeedbackStyle.Soft
  return play(light ? AndroidHaptics.Context_Click : AndroidHaptics.Long_Press)
}

/** An outcome: Android's confirm or reject (API 30+), else a click or a thud. */
export function notificationAsync(type: NotificationFeedbackType = NotificationFeedbackType.Success): Promise<void> {
  if (!ANDROID) return Haptics.notificationAsync(type)
  const ok = type === NotificationFeedbackType.Success
  if (API >= 30) return play(ok ? AndroidHaptics.Confirm : AndroidHaptics.Reject)
  return play(ok ? AndroidHaptics.Context_Click : AndroidHaptics.Long_Press)
}
