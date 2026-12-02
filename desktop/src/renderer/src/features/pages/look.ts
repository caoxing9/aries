// How the app looks, from Settings › Appearance: a colour theme (a preset, or
// a background and an accent of one's own) as the page's colour variables,
// compact (Tailwind's spacing unit, smaller), how wide the conversation
// goes (`--content-width`, for the conversation and the composer), one's
// own messages' colour (`--bubble`) and a table's lines. And the settings
// file, the look's source (its keys: `toFile`), read as the app starts,
// written as they change and followed as it is saved by hand. The
// fonts and the text size themselves are the frame's
// (`features/shell/frame.ts`).

import { type ColorTheme, type Settings, updateSettings, useSettings } from '@/store/settings'
import { fontName, fontSizeOf } from '../shell/frame'

interface Tone {
  bg: number
  fg: number
  accent: number
}

/** The colour themes: (key, name, swatch, light, dark). Ivory & Clay (`''`) is the stylesheet's own. */
export const THEME_PRESETS: [string, string, number, Tone, Tone][] = [
  ['', 'Ivory & Clay', 0xc96442, { bg: 0xfaf9f5, fg: 0x1f1e1d, accent: 0xc96442 }, { bg: 0x262624, fg: 0xf5f4ee, accent: 0xd97757 }],
  ['graphite', 'Graphite', 0x6b7280, { bg: 0xffffff, fg: 0x1a1a1a, accent: 0x339cff }, { bg: 0x181818, fg: 0xececec, accent: 0x339cff }],
  ['midnight', 'Midnight', 0x3b82f6, { bg: 0xf5f7fb, fg: 0x111827, accent: 0x3b82f6 }, { bg: 0x0f1420, fg: 0xe5e9f0, accent: 0x60a5fa }],
  ['forest', 'Forest', 0x2f855a, { bg: 0xf4f7f2, fg: 0x1c2a1f, accent: 0x2f855a }, { bg: 0x141c17, fg: 0xe6efe8, accent: 0x48bb78 }],
  ['rose', 'Rose', 0xd6336c, { bg: 0xfbf6f7, fg: 0x2a1d21, accent: 0xd6336c }, { bg: 0x1f1719, fg: 0xf4e9ec, accent: 0xf06595 }],
  ['mono', 'Mono', 0x000000, { bg: 0xffffff, fg: 0x000000, accent: 0x000000 }, { bg: 0x000000, fg: 0xffffff, accent: 0xffffff }],
]

export const presetOf = (key: string) => THEME_PRESETS.find((p) => p[0] === key) ?? THEME_PRESETS[0]

/** Solid backgrounds and accents to pick from at a press. */
export const BACKGROUNDS = [0xffffff, 0xf7f5ef, 0xeef1f5, 0xe9efe6, 0x2b2b2b, 0x1e1e1e, 0x101418, 0x000000]
export const ACCENTS = [0xc96442, 0x339cff, 0x7c5cff, 0x10a37f, 0xe5484d, 0xf59e0b, 0x000000]

export const hexOf = (c: number): string => `#${c.toString(16).padStart(6, '0')}`

/** `#rrggbb` (or `rrggbb`, `#rgb`) as a number. */
export function parseHex(text: string): number | null {
  let h = text.trim().replace(/^#/, '')
  if (h.length === 3) h = [...h].map((c) => c + c).join('')
  return /^[0-9a-f]{6}$/i.test(h) ? Number.parseInt(h, 16) : null
}

/** `a` moved `amount` of the way to `b`, channel by channel. */
export function mix(a: number, b: number, amount: number): number {
  const t = Math.min(1, Math.max(0, amount))
  let out = 0
  for (const shift of [16, 8, 0]) {
    const x = (a >> shift) & 0xff
    const y = (b >> shift) & 0xff
    out |= Math.min(255, Math.round(x + (y - x) * t)) << shift
  }
  return out
}

/** WCAG's relative luminance, 0 (black) to 1 (white). */
export function luminance(c: number): number {
  const lin = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin((c >> 16) & 0xff) + 0.7152 * lin((c >> 8) & 0xff) + 0.0722 * lin(c & 0xff)
}

/** `accent`, or `fg` when it would barely show on `bg`. */
function readableAccent(accent: number, bg: number, fg: number): number {
  const [a, b] = [luminance(accent), luminance(bg)]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 1.8 ? fg : accent
}

const onColor = (c: number): number => (luminance(c) > 0.45 ? 0x1a1a1a : 0xffffff)

/** One appearance's colours, as the page's variables (shadcn's names). */
function variables(t: Tone, dark: boolean, accentOverride: number | null): Record<string, string> {
  const toward = (amount: number) => mix(t.bg, t.fg, amount)
  const sidebar = dark ? mix(t.bg, 0x000000, 0.18) : toward(0.035)
  const accent = readableAccent(accentOverride ?? t.accent, t.bg, t.fg)
  const popover = dark ? toward(0.05) : mix(t.bg, 0xffffff, 0.5)
  const border = toward(0.09)
  const strong = toward(0.15)
  const v: Record<string, number> = {
    background: t.bg,
    foreground: t.fg,
    card: dark ? toward(0.025) : popover,
    popover,
    primary: accent,
    'primary-foreground': onColor(accent),
    secondary: toward(0.05),
    muted: toward(0.05),
    'muted-foreground': mix(t.fg, t.bg, 0.42),
    accent: toward(0.09),
    border,
    input: dark ? strong : border,
    ring: accent,
    sidebar,
    'sidebar-primary': accent,
    'sidebar-primary-foreground': onColor(accent),
    'sidebar-accent': mix(sidebar, t.fg, dark ? 0.1 : 0.07),
    'sidebar-border': dark ? mix(sidebar, t.fg, 0.1) : border,
    'sidebar-ring': accent,
  }
  return Object.fromEntries(Object.entries(v).map(([k, c]) => [k, hexOf(c)]))
}

const block = (selector: string, vars: Record<string, string>) =>
  `${selector}{${Object.entries(vars)
    .map(([k, v]) => `--${k}:${v};`)
    .join('')}}`

/**
 * The stylesheet a theme makes: nothing for Ivory & Clay with its own
 * accent (the stylesheet's); a background of one's own sets the
 * appearance its lightness asks for.
 */
export function themeCss(theme: ColorTheme): { css: string; scheme: 'light' | 'dark' | null } {
  const bg = theme.background ? parseHex(theme.background) : null
  const accent = theme.accent ? parseHex(theme.accent) : null
  if (bg !== null) {
    const light = luminance(bg) > 0.4
    const p = presetOf(theme.preset)
    const tone: Tone = { bg, fg: light ? 0x1f1e1d : 0xf2f1ec, accent: accent ?? (light ? p[3].accent : p[4].accent) }
    const vars = variables(tone, !light, null)
    const sidebar = vars.sidebar
    return {
      css: `${block(':root,html.vibrant', vars)}html.vibrant{--sidebar:color-mix(in oklab, ${sidebar} 45%, transparent);}`,
      scheme: light ? 'light' : 'dark',
    }
  }
  if (!theme.preset && accent === null) return { css: '', scheme: null }
  const p = presetOf(theme.preset)
  if (!theme.preset) {
    // Ivory & Clay's hand-made colours with another accent.
    const [l, d] = [readableAccent(accent!, p[3].bg, p[3].fg), readableAccent(accent!, p[4].bg, p[4].fg)]
    const acc = (c: number) => ({ primary: hexOf(c), 'primary-foreground': hexOf(onColor(c)), ring: hexOf(c), 'sidebar-primary': hexOf(c), 'sidebar-primary-foreground': hexOf(onColor(c)), 'sidebar-ring': hexOf(c) })
    return { css: `${block(':root', acc(l))}@media (prefers-color-scheme: dark){${block(':root', acc(d))}}`, scheme: null }
  }
  const [light, dark] = [variables(p[3], false, accent), variables(p[4], true, accent)]
  const tinted = (vars: Record<string, string>, amount: number) => `html.vibrant{--sidebar:color-mix(in oklab, ${vars.sidebar} ${amount}%, transparent);}`
  return {
    css: `${block(':root', light)}${tinted(light, 45)}@media (prefers-color-scheme: dark){${block(':root', dark)}${tinted(dark, 40)}}`,
    scheme: null,
  }
}

/** Standard, the conversation's column with its rail's gutter (`.rail-gutter`). */
const STANDARD = '868px'

/** Wide's share of the room as set, in percent: 50 to 100, by fives. */
export const widePercentOf = (p: number): number => Math.round(Math.min(100, Math.max(50, Number.isFinite(p) ? p : 80)) / 5) * 5

/** How wide the column goes: wide is a share of the room, never narrower than standard. */
function widthOf(s: Settings): string {
  if (s.contentWidth === 'full') return '100%'
  if (s.contentWidth === 'wide') return `max(${STANDARD}, ${widePercentOf(s.contentWidthPercent)}%)`
  return STANDARD
}

function styleElement(id: string): HTMLStyleElement {
  let el = document.getElementById(id) as HTMLStyleElement | null
  if (!el) {
    el = document.createElement('style')
    el.id = id
    document.head.appendChild(el)
  }
  return el
}

/** Draws the page as the settings say. */
export function applyLook(s: Settings): void {
  if (typeof document === 'undefined') return
  const theme = themeCss(s.colorTheme)
  styleElement('aries-theme').textContent = theme.css
  // A background of one's own decides light or dark while it is there.
  window.aries?.setAppearance?.(theme.scheme ?? s.appearance)
  const root = document.documentElement
  root.style.setProperty('--spacing', s.compact ? 'calc(0.25rem * 0.82)' : '')
  if (!s.compact) root.style.removeProperty('--spacing')
  root.style.setProperty('--content-width', widthOf(s))
  root.dataset.compact = s.compact ? 'true' : 'false'
  // One's own messages: a colour of one's own, the text on it light or dark as it asks.
  const bubble = s.bubbleColor ? parseHex(s.bubbleColor) : null
  if (bubble === null) {
    root.style.removeProperty('--bubble')
    root.style.removeProperty('--bubble-fg')
  } else {
    root.style.setProperty('--bubble', hexOf(bubble))
    root.style.setProperty('--bubble-fg', hexOf(luminance(bubble) > 0.45 ? 0x1f1e1d : 0xf5f4ee))
  }
  root.dataset.tableLines = s.tableLines
}

/** The appearance the window takes: a background of one's own decides it. */
export const appearanceFor = (s: Settings): Settings['appearance'] => themeCss(s.colorTheme).scheme ?? s.appearance

// ---------------------------------------------------------------------------
// The settings file's keys (`~/.aries/settings.json`), the look's source:
// what Settings changes is written there, an edit there by hand shows at
// once, and a key taken out goes back to its default.

/** The settings the file holds (each with its key there, see `toFile`). */
const FILE_SETTINGS = [
  'appearance',
  'colorTheme',
  'bubbleColor',
  'fontFamily',
  'monoFontFamily',
  'fontSize',
  'contentWidth',
  'contentWidthPercent',
  'compact',
  'tableLines',
] as const satisfies readonly (keyof Settings)[]

const DEFAULTS: Pick<Settings, (typeof FILE_SETTINGS)[number]> = {
  appearance: 'system',
  colorTheme: { preset: '', background: null, accent: null },
  bubbleColor: null,
  fontFamily: '',
  monoFontFamily: '',
  fontSize: 14,
  contentWidth: 'standard',
  contentWidthPercent: 80,
  compact: false,
  tableLines: 'grid',
}

const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | undefined => (all.includes(v as T) ? (v as T) : undefined)
const color = (v: unknown): string | null | undefined => {
  if (v === null) return null
  if (typeof v !== 'string') return undefined
  const c = parseHex(v)
  return c === null ? undefined : hexOf(c)
}
const presetKey = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const k = v.trim().toLowerCase()
  if (k === 'ivory' || k === 'ivory & clay' || k === '') return ''
  return THEME_PRESETS.some((p) => p[0] === k) ? k : undefined
}

/**
 * The settings the file's keys say: those it has and makes sense of (an odd
 * value is passed over); `whole`, the rest at their defaults too.
 */
export function fromFile(v: Record<string, unknown>, whole = false): Partial<Settings> {
  const out: Partial<Settings> = whole ? { ...DEFAULTS, colorTheme: { ...DEFAULTS.colorTheme } } : {}
  const appearance = oneOf(v.appearance, ['system', 'light', 'dark'] as const)
  if (appearance) out.appearance = appearance
  const preset = presetKey(v.colorTheme)
  const accent = color(v.accentColor)
  const background = color(v.backgroundColor)
  if (preset !== undefined || accent !== undefined || background !== undefined || whole) {
    const now = out.colorTheme ?? useSettings.getState().colorTheme
    out.colorTheme = {
      preset: preset ?? (whole ? '' : now.preset),
      accent: accent !== undefined ? accent : whole ? null : now.accent,
      background: background !== undefined ? background : whole ? null : now.background,
    }
  }
  const bubble = color(v.bubbleColor)
  if (bubble !== undefined) out.bubbleColor = bubble
  if (typeof v.fontFamily === 'string') out.fontFamily = fontName(v.fontFamily)
  if (typeof v.monoFontFamily === 'string') out.monoFontFamily = fontName(v.monoFontFamily)
  if (typeof v.fontSize === 'number' && Number.isFinite(v.fontSize)) out.fontSize = fontSizeOf(v.fontSize)
  const width = oneOf(v.contentWidth, ['standard', 'wide', 'full'] as const)
  if (width) out.contentWidth = width
  if (typeof v.contentWidthPercent === 'number') out.contentWidthPercent = widePercentOf(v.contentWidthPercent)
  if (typeof v.compact === 'boolean') out.compact = v.compact
  const lines = oneOf(v.tableLines, ['grid', 'rows'] as const)
  if (lines) out.tableLines = lines
  return out
}

/** The file's keys for the settings: a default as `null` (left out of the file). */
export function toFile(s: Settings): Record<string, unknown> {
  const or = <T>(v: T, d: T) => (v === d || v === '' ? null : v)
  return {
    appearance: or(s.appearance, DEFAULTS.appearance),
    colorTheme: s.colorTheme.preset || null,
    accentColor: s.colorTheme.accent,
    backgroundColor: s.colorTheme.background,
    bubbleColor: s.bubbleColor,
    fontFamily: or(s.fontFamily, ''),
    monoFontFamily: or(s.monoFontFamily, ''),
    fontSize: or(s.fontSize, 14),
    contentWidth: or(s.contentWidth, DEFAULTS.contentWidth),
    contentWidthPercent: or(widePercentOf(s.contentWidthPercent), 80),
    compact: or(s.compact, false),
    tableLines: or(s.tableLines, DEFAULTS.tableLines),
  }
}

/** All the file's settings back at their defaults (Customize › Reset). */
export const resetLook = (): void => updateSettings({ ...DEFAULTS, colorTheme: { ...DEFAULTS.colorTheme } })

/** Of `patch`, what differs from now (so the file's own news is not written back to it). */
function changes(patch: Partial<Settings>): Partial<Settings> {
  const now = useSettings.getState() as unknown as Record<string, unknown>
  return Object.fromEntries(Object.entries(patch).filter(([k, v]) => JSON.stringify(now[k]) !== JSON.stringify(v))) as Partial<Settings>
}

let fileRead = false

function startLook(): void {
  if (typeof window === 'undefined' || !window.aries) return
  // After the shell's own start, which sets the appearance too.
  setTimeout(() => applyLook(useSettings.getState()), 0)
  useSettings.subscribe((s, before) => {
    if (
      s.colorTheme !== before.colorTheme ||
      s.compact !== before.compact ||
      s.contentWidth !== before.contentWidth ||
      s.contentWidthPercent !== before.contentWidthPercent ||
      s.bubbleColor !== before.bubbleColor ||
      s.tableLines !== before.tableLines ||
      s.appearance !== before.appearance
    )
      // After every other listener (the shell sets the appearance too).
      queueMicrotask(() => applyLook(useSettings.getState()))
    if (fileRead && FILE_SETTINGS.some((k) => s[k] !== before[k])) void window.aries.settings?.writeFile(toFile(s))
  })
  // What the file says, read as the app starts, wins; then the file is
  // written whole, the settings it did not have included.
  void window.aries.settings
    ?.file()
    .then((v) => {
      const patch = changes(fromFile(v))
      if (Object.keys(patch).length) updateSettings(patch)
    })
    .catch(() => {})
    .finally(() => {
      fileRead = true
      void window.aries.settings?.writeFile(toFile(useSettings.getState()))
    })
  // Saved by hand: as it says, a key taken out back to its default.
  window.aries.settings?.onFileChanged?.((v) => {
    const patch = changes(fromFile(v, true))
    if (Object.keys(patch).length) updateSettings(patch)
  })
}

startLook()
