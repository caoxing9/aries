import * as Haptics from 'expo-haptics'
import { AndroidHaptics, ImpactFeedbackStyle, NotificationFeedbackType } from 'expo-haptics'
import { Platform } from 'react-native'

export { ImpactFeedbackStyle, NotificationFeedbackType }

const ANDROID = Platform.OS === 'android'
const API = ANDROID ? Number(Platform.Version) : 0

function play(type: AndroidHaptics): Promise<void> {
  return Haptics.performAndroidHapticsAsync(type).catch(() => undefined)
}

export function selectionAsync(): Promise<void> {
  return ANDROID ? play(AndroidHaptics.Clock_Tick) : Haptics.selectionAsync()
}

export function impactAsync(style: ImpactFeedbackStyle = ImpactFeedbackStyle.Medium): Promise<void> {
  if (!ANDROID) return Haptics.impactAsync(style)
  const light = style === ImpactFeedbackStyle.Light || style === ImpactFeedbackStyle.Soft
  return play(light ? AndroidHaptics.Context_Click : AndroidHaptics.Long_Press)
}

export function notificationAsync(type: NotificationFeedbackType = NotificationFeedbackType.Success): Promise<void> {
  if (!ANDROID) return Haptics.notificationAsync(type)
  const ok = type === NotificationFeedbackType.Success
  if (API >= 30) return play(ok ? AndroidHaptics.Confirm : AndroidHaptics.Reject)
  return play(ok ? AndroidHaptics.Context_Click : AndroidHaptics.Long_Press)
}
