// The phone's short sounds (`src/lib/sounds.ts`), played as the system's
// own are: with what else plays and not in its place, at the ringer's
// volume, and not at all while the phone is silenced. Each is given once as
// samples (`load`) and played by name. Missing (Expo Go, an older binary
// under an update): `null`, and there is no sound.

import { requireOptionalNativeModule } from 'expo-modules-core'

interface Native {
  /** Keeps `pcm` (base64 of mono 16-bit samples, little-endian, at `rate`) as the sound `name`. */
  load(name: string, pcm: string, rate: number): void
  /** Plays a sound kept; nothing when there is none of that name. */
  play(name: string): void
}

export const player = requireOptionalNativeModule<Native>('AriesSound')
