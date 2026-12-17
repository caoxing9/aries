// The Home Screen widgets' snapshot (iOS 17+): kept in the app group the
// widget reads (`targets/live-activity/UsageWidgets.swift`). Nothing on
// Android, nor in a build signed without the app group.

import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  supported(): boolean
  read(): string
  write(json: string): void
}

const native = requireOptionalNativeModule<Native>('AriesWidgets')

export const widgetsSupported = (): boolean => native?.supported() ?? false
/** The snapshot kept (JSON), empty when none. */
export const readWidgetSnapshot = (): string => native?.read() ?? ''
export const writeWidgetSnapshot = (json: string): void => native?.write(json)
