import { requireOptionalNativeModule } from 'expo-modules-core'

export interface Heard {
  audio: string
  levels: number[]
}

interface Native {
  start(): Promise<void>
  stop(): void
  addListener(event: 'audio', listener: (heard: Heard) => void): { remove(): void }
}

export const mic = requireOptionalNativeModule<Native>('AriesMic')
