// Short 8-bit sounds, made as they play (square and triangle waves, Web
// Audio): no files. The island at the notch's (`features/island.ts`), and
// dictation's, softer (`features/composer/speech.ts`). Their notes are
// `@aries/core/tunes`, which the phone plays too.

import { ATTACK, FLOOR, HELD, TUNES, type Tune } from '@aries/core/tunes'

export type { Tune }

let context: AudioContext | null = null

export function playTune(tune: Tune): void {
  try {
    context ??= new AudioContext()
    const ctx = context
    if (ctx.state === 'suspended') void ctx.resume()
    const { wave, volume, notes } = TUNES[tune]
    const start = ctx.currentTime + 0.02
    for (const [hz, at, length] of notes) {
      const t = start + at
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = wave
      osc.frequency.setValueAtTime(hz, t)
      // A quick attack, a short fall: a chip's blip, not a click.
      gain.gain.setValueAtTime(0, t)
      gain.gain.linearRampToValueAtTime(volume, t + ATTACK)
      gain.gain.setValueAtTime(volume, t + length * HELD)
      gain.gain.exponentialRampToValueAtTime(FLOOR, t + length)
      osc.connect(gain).connect(ctx.destination)
      osc.start(t)
      osc.stop(t + length + 0.02)
    }
  } catch {
    // No audio here (a test, a machine without output): silence.
  }
}
