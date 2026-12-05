// The microphone as dictation needs it (`src/features/chat/dictation.ts`):
// 16 kHz mono, 16-bit, told a tenth of a second or so at a time while it
// records, with how loud each twentieth of a second was (for the bars the
// composer draws). Missing (Expo Go, an older binary under an update):
// `null`, and the composer has no microphone.

import { requireOptionalNativeModule } from 'expo-modules-core'

export interface Heard {
  /** Base64 of the samples, little-endian. */
  audio: string
  /** How loud it was, 0 (silence) to 1 (a raised voice), for each twentieth of a second of it. */
  levels: number[]
}

interface Native {
  /** Asks for the microphone if it was not asked yet, and records; rejects when it may not, or cannot. */
  start(): Promise<void>
  stop(): void
  addListener(event: 'audio', listener: (heard: Heard) => void): { remove(): void }
}

export const mic = requireOptionalNativeModule<Native>('AriesMic')
