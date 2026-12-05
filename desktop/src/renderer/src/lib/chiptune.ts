// Short 8-bit sounds, made as they play (square and triangle waves, Web
// Audio): no files. The island at the notch's (`features/island.ts`), and
// dictation's, softer (`features/composer/speech.ts`).

export type Tune = 'attention' | 'done' | 'failed' | 'listening' | 'heard'

/** Each note: its pitch (Hz), when it starts and how long it lasts (s). */
type Note = [hz: number, at: number, length: number]

const TUNES: Record<Tune, { wave: OscillatorType; volume: number; notes: Note[] }> = {
  // Two rising notes: something waits for you.
  attention: {
    wave: 'square',
    volume: 0.05,
    notes: [
      [659.25, 0, 0.08],
      [987.77, 0.09, 0.16],
    ],
  },
  // C E G C, up: it ended.
  done: {
    wave: 'square',
    volume: 0.04,
    notes: [
      [523.25, 0, 0.07],
      [659.25, 0.07, 0.07],
      [783.99, 0.14, 0.07],
      [1046.5, 0.21, 0.2],
    ],
  },
  // Down, low: it failed.
  failed: {
    wave: 'triangle',
    volume: 0.12,
    notes: [
      [392, 0, 0.12],
      [311.13, 0.13, 0.12],
      [233.08, 0.26, 0.28],
    ],
  },
  // Two soft notes up: the microphone listens. Shorter than a syllable, so
  // that the microphone hearing them makes no word of them.
  listening: {
    wave: 'sine',
    volume: 0.09,
    notes: [
      [587.33, 0, 0.06],
      [880, 0.07, 0.09],
    ],
  },
  // And down: it stopped listening.
  heard: {
    wave: 'sine',
    volume: 0.09,
    notes: [
      [880, 0, 0.06],
      [587.33, 0.07, 0.09],
    ],
  },
}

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
      gain.gain.linearRampToValueAtTime(volume, t + 0.005)
      gain.gain.setValueAtTime(volume, t + length * 0.6)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + length)
      osc.connect(gain).connect(ctx.destination)
      osc.start(t)
      osc.stop(t + length + 0.02)
    }
  } catch {
    // No audio here (a test, a machine without output): silence.
  }
}
