// Shortcuts as macOS writes them (`⇧⌘T`, `⌘,`, `⌃``), read so a key press
// can be matched against them: a command registered with its shortcut is
// run by it.

export interface Chord {
  meta: boolean
  ctrl: boolean
  shift: boolean
  alt: boolean
  /** Lowercase (`t`, `,`, `1`, `enter`). */
  key: string
}

const NAMED: Record<string, string> = {
  '↵': 'enter',
  '⏎': 'enter',
  '⌫': 'backspace',
  '⎋': 'escape',
  '⇥': 'tab',
  '␣': ' ',
  '←': 'arrowleft',
  '→': 'arrowright',
  '↑': 'arrowup',
  '↓': 'arrowdown',
}

/** `⇧⌘T` as a chord; null when it is not one (a range like `⌘1–9`). */
export function parseShortcut(label: string): Chord | null {
  const chord: Chord = { meta: false, ctrl: false, shift: false, alt: false, key: '' }
  let rest = label.trim()
  for (;;) {
    const c = rest.charAt(0)
    if (c === '⌘') chord.meta = true
    else if (c === '⌃') chord.ctrl = true
    else if (c === '⇧') chord.shift = true
    else if (c === '⌥') chord.alt = true
    else break
    rest = rest.slice(1)
  }
  if (!rest || /[–-]/.test(rest.slice(1))) return null
  chord.key = NAMED[rest] ?? rest.toLowerCase()
  return chord
}

/** The key a press means, whatever ⇧ or ⌥ made of it (`code` for letters and digits). */
function keyOf(e: Pick<KeyboardEvent, 'key' | 'code'>): string {
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase()
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5)
  if (e.code === 'Comma') return ','
  if (e.code === 'Period') return '.'
  if (e.code === 'Backquote') return '`'
  if (e.code === 'Slash') return '/'
  return e.key.toLowerCase()
}

export function matches(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  chord: Chord,
): boolean {
  return (
    e.metaKey === chord.meta &&
    e.ctrlKey === chord.ctrl &&
    e.shiftKey === chord.shift &&
    e.altKey === chord.alt &&
    keyOf(e) === chord.key
  )
}

/** ⌘1 … ⌘9 alone: which, else null. */
export function digitOf(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
): number | null {
  if (!e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null
  const k = keyOf(e)
  return /^[1-9]$/.test(k) ? Number(k) : null
}

/**
 * A press as a shortcut's label (`⌥Space`, `⌃⇧D`, `F5`), for one recorded in
 * Settings (the dictation key); `null` for a modifier alone, or a plain key
 * with no modifier that is not a function key.
 */
export function chordLabel(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
): string | null {
  if (['Meta', 'Control', 'Shift', 'Alt', 'CapsLock', 'Fn', 'FnLock'].includes(e.key)) return null
  const k = keyOf(e)
  const name =
    k === ' '
      ? 'Space'
      : /^f\d{1,2}$/.test(k)
        ? k.toUpperCase()
        : k.length === 1
          ? k.toUpperCase()
          : k.charAt(0).toUpperCase() + k.slice(1)
  const mods = `${e.ctrlKey ? '⌃' : ''}${e.altKey ? '⌥' : ''}${e.shiftKey ? '⇧' : ''}${e.metaKey ? '⌘' : ''}`
  if (!mods && !/^F\d{1,2}$/.test(name)) return null
  return mods + name
}
