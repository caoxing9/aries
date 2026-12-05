// The message box, native: text with chips in it (a picture, a file, an
// `@` path), each chip one object character (U+FFFC) of the text, as the
// Mac's composer keeps them.

import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

/** A chip as the native view draws it. */
export interface ChipSpec {
  key: string
  label: string
  icon: 'image' | 'file' | 'folder' | 'bot'
  /** A picture's thumbnail (a file URL). */
  thumb?: string
  /** An `@` path (the theme's colour), not an attachment. */
  mention?: boolean
  mono?: boolean
  /** A file on its way up. */
  dim?: boolean
  failed?: boolean
  /** What it is as copied text. */
  copy: string
}

export type ChangeEvent = { nativeEvent: { text: string; keys: string[]; count: number } }
export type SelectEvent = { nativeEvent: { start: number; end: number } }
export type HeightEvent = { nativeEvent: { height: number } }
export type PasteImageEvent = { nativeEvent: { uri: string; data: string; mime: string; name: string } }
export type PressChipEvent = { nativeEvent: { key: string } }

export interface NativeComposerProps extends ViewProps {
  /** JSON of `{ text, chips, count, caret? }`. */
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
  /** A chip tapped: what it stands for, to open. */
  onPressChip?: (e: PressChipEvent) => void
  /** The box held while nothing is being typed in it (the keyboard down): to dictate. */
  onHold?: () => void
}

export interface NativeComposerRef {
  focus(): Promise<void>
  blur(): Promise<void>
}

export const NativeComposer = requireNativeView<NativeComposerProps>('AriesComposer')
