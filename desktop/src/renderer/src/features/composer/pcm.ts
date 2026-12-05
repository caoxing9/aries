// A recording made ready for the service (`speech.ts`): at 16 kHz, as
// 16-bit samples in base64; and its text put in beside what is there.

/** The rate the service's models hear at. */
export const RATE = 16_000

/** `samples` at `rate`, made 16 kHz (linearly: speech has little above 8 kHz). */
export function resample(samples: Float32Array, rate: number): Float32Array {
  if (rate === RATE) return samples
  const ratio = rate / RATE
  const out = new Float32Array(Math.floor(samples.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const at = i * ratio
    const before = Math.floor(at)
    const after = Math.min(before + 1, samples.length - 1)
    out[i] = samples[before] + (samples[after] - samples[before]) * (at - before)
  }
  return out
}

export function pcm16(samples: Float32Array): Uint8Array {
  const out = new DataView(new ArrayBuffer(samples.length * 2))
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return new Uint8Array(out.buffer)
}

/**
 * How loud `samples` are, 0 (silence) to 1 (a raised voice), for showing:
 * the room's hum stays near nothing, and a quiet word and a loud one differ.
 */
export function loudness(samples: Float32Array): number {
  if (!samples.length) return 0
  let squares = 0
  for (let i = 0; i < samples.length; i++) squares += samples[i] * samples[i]
  return Math.min(1, (Math.sqrt(squares / samples.length) / 0.15) ** 0.6)
}

export function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/**
 * `text` put in at the caret, with a space before it where it would run
 * into a word (English after English); Chinese after Chinese runs on.
 */
export function spaced(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:)]$/.test(before) && /^[A-Za-z0-9(]/.test(text) ? ` ${text}` : text
}
