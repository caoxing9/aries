import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  supported(): boolean
  read(): string
  write(json: string): void
}

const native = requireOptionalNativeModule<Native>('AriesWidgets')

export const widgetsSupported = (): boolean => native?.supported() ?? false
export const readWidgetSnapshot = (): string => native?.read() ?? ''
export const writeWidgetSnapshot = (json: string): void => native?.write(json)
