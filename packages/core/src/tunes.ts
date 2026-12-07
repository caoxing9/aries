// Aries' short sounds, as notes: the Mac plays them as they are (Web Audio,
// `desktop/…/lib/chiptune.ts`), the phone from their samples (`rendered`,
// `mobile/src/lib/sounds.ts`). No files.

export type Tune = 'attention' | 'done' | 'failed' | 'listening' | 'heard' | 'sent'

/** Each note: its pitch (Hz), when it starts and how long it lasts (s). */
export type Note = [hz: number, at: number, length: number]

export type Wave = 'sine' | 'square' | 'triangle'

export const TUNES: Record<Tune, { wave: Wave; volume: number; notes: Note[] }> = {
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
  // A quick fifth up, the second note let ring: a message left.
  sent: {
    wave: 'sine',
    volume: 0.08,
    notes: [
      [783.99, 0, 0.05],
      [1174.66, 0.05, 0.13],
    ],
  },
}

/** A note's attack (s): quick, so that it is a blip and not a click. */
export const ATTACK = 0.005
/** How far through a note it holds before it falls. */
export const HELD = 0.6
/** What a note falls to. */
export const FLOOR = 0.0001

function wave(kind: Wave, turns: number): number {
  const at = turns - Math.floor(turns)
  if (kind === 'square') return at < 0.5 ? 1 : -1
  if (kind === 'triangle') return 1 - 4 * Math.abs(Math.round(at) - at)
  return Math.sin(2 * Math.PI * at)
}

/** How loud a note is `t` seconds into its `length`: up at once, held, then falling away. */
function level(t: number, length: number): number {
  if (t < ATTACK) return t / ATTACK
  const held = Math.max(ATTACK, length * HELD)
  return t <= held ? 1 : FLOOR ** ((t - held) / (length - held))
}

/**
 * `tune` as 16-bit samples at `rate`, `louder` times its volume (a phone's
 * speaker is not a Mac's): what Web Audio plays of the same notes.
 */
export function rendered(tune: Tune, rate: number, louder = 1): Int16Array {
  const { wave: kind, volume, notes } = TUNES[tune]
  const ends = Math.max(...notes.map(([, at, length]) => at + length))
  const out = new Float64Array(Math.ceil(ends * rate))
  for (const [hz, at, length] of notes) {
    const from = Math.round(at * rate)
    const count = Math.min(out.length - from, Math.floor(length * rate))
    for (let i = 0; i < count; i++) out[from + i] += wave(kind, (hz * i) / rate) * level(i / rate, length)
  }
  const gain = volume * louder
  return Int16Array.from(out, (sample) => Math.round(Math.max(-1, Math.min(1, sample * gain)) * 32767))
}
