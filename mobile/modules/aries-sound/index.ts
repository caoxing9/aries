import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  load(name: string, pcm: string, rate: number): void
  play(name: string): void
}

export const player = requireOptionalNativeModule<Native>('AriesSound')
