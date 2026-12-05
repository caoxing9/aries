// The phone's short sounds: dictation beginning and ending, a message
// sent. The Mac's notes (`@aries/core/tunes`), made samples the first time
// each is played and handed to `modules/aries-sound`, which plays them as
// the system plays its own: not at all while the phone is silenced.
// Settings › Sending turns them off.

import { rendered, type Tune } from '@aries/core/tunes'
import { settings } from '@/features/settings/store'
import { player } from '../../modules/aries-sound'

export type Sound = Extract<Tune, 'listening' | 'heard' | 'sent'>

/** Whether this build plays sounds (not Expo Go, nor an older binary under an update). */
export const hasSounds = !!player

const RATE = 44_100
/** The notes' volumes are for a Mac's speakers at a desk; a phone's are smaller, and it is held away. */
const LOUDER = 3.5

const loaded = new Set<Sound>()

function base64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((sample, i) => view.setInt16(i * 2, sample, true))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

export function playSound(sound: Sound): void {
  if (!player || !settings().sounds) return
  try {
    if (!loaded.has(sound)) {
      player.load(sound, base64(rendered(sound, RATE, LOUDER)), RATE)
      loaded.add(sound)
    }
    player.play(sound)
  } catch {
    // No sound is not worth an error.
  }
}
