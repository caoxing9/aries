// Subtle Web Audio tactile foley for Follow-ups ("待办"): warm stamp thud,
// airy snooze whoosh, paper flip, crisp tear, and cheerful auto-resolved chime.
// Strictly opt-out persisted in localStorage; safe no-op without AudioContext.

const STORAGE_KEY = 'aries.todo.sound'
const IDLE_SUSPEND_MS = 2000

export type TodoSoundKind = 'stamp' | 'auto' | 'whoosh' | 'tear' | 'flip' | 'tick' | 'poke'

const SOUND_DURATION_MS: Record<TodoSoundKind, number> = {
  stamp: 320,
  auto: 420,
  whoosh: 150,
  tear: 110,
  flip: 100,
  tick: 60,
  poke: 170,
}

let audioCtx: AudioContext | null = null
let suspendTimer: ReturnType<typeof setTimeout> | null = null
let cachedEnabled: boolean | null = null
let storageListening = false

function ensureStorageSync(): void {
  if (storageListening || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  storageListening = true
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) {
      cachedEnabled = e.newValue !== 'off'
    }
  })
}

function clearSuspendTimer(): void {
  if (suspendTimer) {
    clearTimeout(suspendTimer)
    suspendTimer = null
  }
}

function scheduleIdleSuspend(afterMs: number): void {
  clearSuspendTimer()
  suspendTimer = setTimeout(() => {
    suspendTimer = null
    if (audioCtx && audioCtx.state === 'running') {
      void audioCtx.suspend().catch(() => {})
    }
  }, afterMs)
}

export function isTodoSoundEnabled(): boolean {
  if (cachedEnabled !== null) return cachedEnabled
  ensureStorageSync()
  try {
    cachedEnabled = localStorage.getItem(STORAGE_KEY) !== 'off'
  } catch {
    cachedEnabled = true
  }
  return cachedEnabled
}

export function setTodoSoundEnabled(on: boolean): void {
  ensureStorageSync()
  cachedEnabled = on
  try {
    localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off')
  } catch {
    // ignore storage errors
  }
  if (!on && audioCtx && audioCtx.state === 'running') {
    clearSuspendTimer()
    void audioCtx.suspend().catch(() => {})
  }
}

function getCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!audioCtx) audioCtx = new Ctor()
  clearSuspendTimer()
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {})
  }
  return audioCtx
}

/** Test-only reset for cached AudioContext & preference state. */
export function _resetTodoSoundForTest(): void {
  clearSuspendTimer()
  audioCtx = null
  cachedEnabled = null
}

export function playTodoSound(kind: TodoSoundKind): void {
  if (!isTodoSoundEnabled()) return
  const ctx = getCtx()
  if (!ctx) return
  const now = ctx.currentTime
  scheduleIdleSuspend(SOUND_DURATION_MS[kind] + IDLE_SUSPEND_MS)

  try {
    if (kind === 'stamp') {
      // Soft wooden postmark thud + warm harmonic tail.
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(168, now)
      osc.frequency.exponentialRampToValueAtTime(54, now + 0.085)
      gain.gain.setValueAtTime(0.18, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.13)

      const chime = ctx.createOscillator()
      const cg = ctx.createGain()
      chime.type = 'sine'
      chime.frequency.setValueAtTime(587.33, now + 0.04)
      cg.gain.setValueAtTime(0.055, now + 0.04)
      cg.gain.exponentialRampToValueAtTime(0.001, now + 0.28)
      chime.connect(cg).connect(ctx.destination)
      chime.start(now + 0.04)
      chime.stop(now + 0.3)
    } else if (kind === 'auto') {
      // Cheerful ascending major-third sparkle for auto-resolved good news.
      ;[523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = 'sine'
        const t = now + i * 0.07
        osc.frequency.setValueAtTime(freq, t)
        gain.gain.setValueAtTime(0.06, t)
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.25)
        osc.connect(gain).connect(ctx.destination)
        osc.start(t)
        osc.stop(t + 0.26)
      })
    } else if (kind === 'whoosh') {
      const len = Math.floor(ctx.sampleRate * 0.13)
      const buf = ctx.createBuffer(1, len, ctx.sampleRate)
      const data = buf.getChannelData(0)
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len)
      const src = ctx.createBufferSource()
      src.buffer = buf
      const filter = ctx.createBiquadFilter()
      filter.type = 'bandpass'
      filter.frequency.setValueAtTime(1100, now)
      filter.frequency.exponentialRampToValueAtTime(340, now + 0.12)
      const gain = ctx.createGain()
      gain.gain.setValueAtTime(0.085, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.13)
      src.connect(filter).connect(gain).connect(ctx.destination)
      src.start(now)
    } else if (kind === 'tear') {
      const len = Math.floor(ctx.sampleRate * 0.09)
      const buf = ctx.createBuffer(1, len, ctx.sampleRate)
      const data = buf.getChannelData(0)
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * Math.sin((i / len) * Math.PI)
      const src = ctx.createBufferSource()
      src.buffer = buf
      const filter = ctx.createBiquadFilter()
      filter.type = 'highpass'
      filter.frequency.value = 1800
      const gain = ctx.createGain()
      gain.gain.setValueAtTime(0.07, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09)
      src.connect(filter).connect(gain).connect(ctx.destination)
      src.start(now)
    } else if (kind === 'flip') {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(320, now)
      osc.frequency.exponentialRampToValueAtTime(480, now + 0.06)
      gain.gain.setValueAtTime(0.035, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.07)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.08)
    } else if (kind === 'tick') {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(640, now)
      gain.gain.setValueAtTime(0.025, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.035)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.04)
    } else if (kind === 'poke') {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(460, now)
      osc.frequency.exponentialRampToValueAtTime(680, now + 0.09)
      gain.gain.setValueAtTime(0.055, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.15)
    }
  } catch {
    // ignore audio synthesis failures
  }
}
