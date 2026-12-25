export type Tune = 'attention' | 'done' | 'failed' | 'listening' | 'heard' | 'sent'

export type Note = [hz: number, at: number, length: number]

export type Wave = 'sine' | 'square' | 'triangle'

export const TUNES: Record<Tune, { wave: Wave; volume: number; notes: Note[] }> = {
  attention: {
    wave: 'square',
    volume: 0.05,
    notes: [
      [659.25, 0, 0.08],
      [987.77, 0.09, 0.16],
    ],
  },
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
  failed: {
    wave: 'triangle',
    volume: 0.12,
    notes: [
      [392, 0, 0.12],
      [311.13, 0.13, 0.12],
      [233.08, 0.26, 0.28],
    ],
  },
  listening: {
    wave: 'sine',
    volume: 0.09,
    notes: [
      [587.33, 0, 0.06],
      [880, 0.07, 0.09],
    ],
  },
  heard: {
    wave: 'sine',
    volume: 0.09,
    notes: [
      [880, 0, 0.06],
      [587.33, 0.07, 0.09],
    ],
  },
  sent: {
    wave: 'sine',
    volume: 0.08,
    notes: [
      [783.99, 0, 0.05],
      [1174.66, 0.05, 0.13],
    ],
  },
}

export const ATTACK = 0.005
export const HELD = 0.6
export const FLOOR = 0.0001

function wave(kind: Wave, turns: number): number {
  const at = turns - Math.floor(turns)
  if (kind === 'square') return at < 0.5 ? 1 : -1
  if (kind === 'triangle') return 1 - 4 * Math.abs(Math.round(at) - at)
  return Math.sin(2 * Math.PI * at)
}

function level(t: number, length: number): number {
  if (t < ATTACK) return t / ATTACK
  const held = Math.max(ATTACK, length * HELD)
  return t <= held ? 1 : FLOOR ** ((t - held) / (length - held))
}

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
