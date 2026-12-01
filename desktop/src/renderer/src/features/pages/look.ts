// How the app looks, from Settings › Appearance, as the NSH app draws it
// (`src/ui/kit/tokens.rs`, `src/store.rs`): a colour theme (a preset, or a
// background and an accent of one's own) as the page's colour variables,
// the interface's and the code's fonts, the text size (the page's zoom),
// compact (Tailwind's spacing unit, smaller), and how wide the
// conversation goes (`--content-width`, for the conversation and the
// composer). And the settings file's four keys, read when the app starts
// and written when they change; and the Mac kept awake while agents run.

import { type ColorTheme, fontSizeOf, type Settings, updateSettings, useSettings } from '@/store/settings'
import { useApp } from '@/store/app'
import { isRunning } from '@/lib/model'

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

/** A font setting as typed: the first family of a comma list, without quotes. */
export function fontName(typed: string): string | null {
  const first = typed.split(',')[0]?.trim().replace(/^["']|["']$/g, '').trim() ?? ''
  return first || null
}

const SANS = `-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', sans-serif`
const MONO = `ui-monospace, 'SF Mono', Menlo, monospace`

function fontCss(s: Settings): string {
  const q = (name: string) => `"${name.replace(/"/g, '')}"`
  let css = ''
  if (s.fontFamily) css += `body,.font-sans{font-family:${q(s.fontFamily)},${SANS};}`
  // The code font, Menlo unless one is chosen (the NSH app's default).
  css += `.font-mono,code,pre,kbd,samp,.xterm{font-family:${s.monoFontFamily ? `${q(s.monoFontFamily)},` : ''}Menlo,${MONO};}`
  return css
}

const WIDTHS = { standard: '820px', wide: '1080px', full: '100%' } as const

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
  styleElement('sophon-theme').textContent = theme.css
  // A background of one's own decides light or dark while it is there.
  window.sophon?.setAppearance?.(theme.scheme ?? s.appearance)
  styleElement('sophon-fonts').textContent = fontCss(s)
  const root = document.documentElement
  root.style.zoom = s.fontSize === 14 ? '' : String(fontSizeOf(s.fontSize) / 14)
  root.style.setProperty('--spacing', s.compact ? 'calc(0.25rem * 0.82)' : '')
  if (!s.compact) root.style.removeProperty('--spacing')
  root.style.setProperty('--content-width', WIDTHS[s.contentWidth] ?? WIDTHS.standard)
  root.dataset.compact = s.compact ? 'true' : 'false'
  root.dataset.toolDisplay = s.toolDisplay
}

/** The appearance the window takes: a background of one's own decides it. */
export const appearanceFor = (s: Settings): Settings['appearance'] => themeCss(s.colorTheme).scheme ?? s.appearance

// ---------------------------------------------------------------------------
// The settings file's keys

const FILE_KEYS = ['fontFamily', 'monoFontFamily', 'fontSize', 'compact'] as const

function fromFile(v: Record<string, unknown>): Partial<Settings> {
  const out: Partial<Settings> = {}
  if (typeof v.fontFamily === 'string') out.fontFamily = fontName(v.fontFamily)
  if (typeof v.monoFontFamily === 'string') out.monoFontFamily = fontName(v.monoFontFamily)
  if (typeof v.fontSize === 'number' && Number.isFinite(v.fontSize)) out.fontSize = fontSizeOf(v.fontSize)
  if (typeof v.compact === 'boolean') out.compact = v.compact
  return out
}

let fileRead = false

function startLook(): void {
  if (typeof window === 'undefined' || !window.sophon) return
  // After the shell's own start, which sets the appearance too.
  setTimeout(() => applyLook(useSettings.getState()), 0)
  useSettings.subscribe((s, before) => {
    if (
      s.colorTheme !== before.colorTheme ||
      s.fontFamily !== before.fontFamily ||
      s.monoFontFamily !== before.monoFontFamily ||
      s.fontSize !== before.fontSize ||
      s.compact !== before.compact ||
      s.contentWidth !== before.contentWidth ||
      s.toolDisplay !== before.toolDisplay ||
      s.appearance !== before.appearance
    )
      // After every other listener (the shell sets the appearance too).
      queueMicrotask(() => applyLook(useSettings.getState()))
    if (fileRead && FILE_KEYS.some((k) => s[k] !== before[k])) {
      void window.sophon.settings?.writeFile(Object.fromEntries(FILE_KEYS.map((k) => [k, k === 'fontSize' && s.fontSize === 14 ? null : s[k]])))
    }
    if (s.keepAwake !== before.keepAwake) syncAwake()
  })
  // What the file says, read once as the app starts, wins.
  void window.sophon.settings
    ?.file()
    .then((v) => {
      const patch = fromFile(v)
      if (Object.keys(patch).length) updateSettings(patch)
    })
    .catch(() => {})
    .finally(() => {
      fileRead = true
    })
  // Awake while an agent runs.
  useApp.subscribe((s, before) => {
    if (s.agents !== before.agents) syncAwake()
  })
  syncAwake()
}

let awake: string | null = null
function syncAwake(): void {
  const running = Object.values(useApp.getState().agents).some(isRunning)
  const mode = useSettings.getState().keepAwake
  const key = `${mode}:${running}`
  if (key === awake) return
  awake = key
  window.sophon.settings?.keepAwake(mode, running)
}

startLook()
