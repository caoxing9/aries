import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

export interface ChipSpec {
  key: string
  label: string
  icon: 'image' | 'file' | 'folder' | 'bot'
  thumb?: string
  mention?: boolean
  mono?: boolean
  dim?: boolean
  failed?: boolean
  copy: string
}

export type ChangeEvent = { nativeEvent: { text: string; keys: string[]; count: number } }
export type SelectEvent = { nativeEvent: { start: number; end: number } }
export type HeightEvent = { nativeEvent: { height: number } }
export type PasteImageEvent = { nativeEvent: { uri: string; data: string; mime: string; name: string } }
export type PressChipEvent = { nativeEvent: { key: string } }

export interface NativeComposerProps extends ViewProps {
  content: string
  placeholder?: string
  fontSize?: number
  lineHeight?: number
  insetX?: number
  insetY?: number
  textColor?: string
  placeholderColor?: string
  primaryColor?: string
  mutedColor?: string
  destructiveColor?: string
  autoFocus?: boolean
  onChangeContent?: (e: ChangeEvent) => void
  onSelectRange?: (e: SelectEvent) => void
  onHeight?: (e: HeightEvent) => void
  onPasteImage?: (e: PasteImageEvent) => void
  onPressChip?: (e: PressChipEvent) => void
}

export interface NativeComposerRef {
  focus(): Promise<void>
  blur(): Promise<void>
}

export const NativeComposer = requireNativeView<NativeComposerProps>('AriesComposer')
