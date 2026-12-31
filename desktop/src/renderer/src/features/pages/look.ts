import { isMainWindow } from '@/lib/window'
import { type ColorTheme, defaultSettings, type Settings, updateSettings, useSettings } from '@/store/settings'
import { fontName, fontSizeOf } from '../shell/frame'

interface Tone {
  bg: number
  fg: number
  accent: number
}

export const THEME_PRESETS: [string, string, number, Tone, Tone][] = [
  [
    '',
    'Ivory & Clay',
    0xc96442,
    { bg: 0xfaf9f5, fg: 0x1f1e1d, accent: 0xc96442 },
    { bg: 0x262624, fg: 0xf5f4ee, accent: 0xd97757 },
  ],
  [
    'graphite',
    'Graphite',
    0x6b7280,
    { bg: 0xffffff, fg: 0x1a1a1a, accent: 0x339cff },
    { bg: 0x181818, fg: 0xececec, accent: 0x339cff },
  ],
  [
    'midnight',
    'Midnight',
    0x3b82f6,
    { bg: 0xf5f7fb, fg: 0x111827, accent: 0x3b82f6 },
    { bg: 0x0f1420, fg: 0xe5e9f0, accent: 0x60a5fa },
  ],
  [
    'forest',
    'Forest',
    0x2f855a,
    { bg: 0xf4f7f2, fg: 0x1c2a1f, accent: 0x2f855a },
    { bg: 0x141c17, fg: 0xe6efe8, accent: 0x48bb78 },
  ],
  [
    'rose',
    'Rose',
    0xd6336c,
    { bg: 0xfbf6f7, fg: 0x2a1d21, accent: 0xd6336c },
    { bg: 0x1f1719, fg: 0xf4e9ec, accent: 0xf06595 },
  ],
  [
    'mono',
    'Mono',
    0x000000,
    { bg: 0xffffff, fg: 0x000000, accent: 0x000000 },
    { bg: 0x000000, fg: 0xffffff, accent: 0xffffff },
  ],
  [
    'nord',
    'Nord',
    0x5e81ac,
    { bg: 0xeceff4, fg: 0x2e3440, accent: 0x5e81ac },
    { bg: 0x2e3440, fg: 0xeceff4, accent: 0x88c0d0 },
  ],
  [
    'sand',
    'Sand',
    0xb7791f,
    { bg: 0xf6f1e7, fg: 0x2b2620, accent: 0xb7791f },
    { bg: 0x1e1b16, fg: 0xf1eadc, accent: 0xd69e2e },
  ],
]

export const presetOf = (key: string) => THEME_PRESETS.find((p) => p[0] === key) ?? THEME_PRESETS[0]

export const BACKGROUNDS = [0xffffff, 0xf7f5ef, 0xeef1f5, 0xe9efe6, 0x2b2b2b, 0x1e1e1e, 0x101418, 0x000000]
export const ACCENTS = [0xc96442, 0x339cff, 0x7c5cff, 0x10a37f, 0xe5484d, 0xf59e0b, 0x000000]

export const hexOf = (c: number): string => `#${c.toString(16).padStart(6, '0')}`

export function parseHex(text: string): number | null {
  let h = text.trim().replace(/^#/, '')
  if (h.length === 3) h = [...h].map((c) => c + c).join('')
  return /^[0-9a-f]{6}$/i.test(h) ? Number.parseInt(h, 16) : null
}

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

export function luminance(c: number): number {
  const lin = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin((c >> 16) & 0xff) + 0.7152 * lin((c >> 8) & 0xff) + 0.0722 * lin(c & 0xff)
}

function readableAccent(accent: number, bg: number, fg: number): number {
  const [a, b] = [luminance(accent), luminance(bg)]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 1.8 ? fg : accent
}

const onColor = (c: number): number => (luminance(c) > 0.45 ? 0x1a1a1a : 0xffffff)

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
    const [l, d] = [readableAccent(accent!, p[3].bg, p[3].fg), readableAccent(accent!, p[4].bg, p[4].fg)]
    const acc = (c: number) => ({
      primary: hexOf(c),
      'primary-foreground': hexOf(onColor(c)),
      ring: hexOf(c),
      'sidebar-primary': hexOf(c),
      'sidebar-primary-foreground': hexOf(onColor(c)),
      'sidebar-ring': hexOf(c),
    })
    return {
      css: `${block(':root', acc(l))}@media (prefers-color-scheme: dark){${block(':root', acc(d))}}`,
      scheme: null,
    }
  }
  const [light, dark] = [variables(p[3], false, accent), variables(p[4], true, accent)]
  const tinted = (vars: Record<string, string>, amount: number) =>
    `html.vibrant{--sidebar:color-mix(in oklab, ${vars.sidebar} ${amount}%, transparent);}`
  return {
    css: `${block(':root', light)}${tinted(light, 45)}@media (prefers-color-scheme: dark){${block(':root', dark)}${tinted(dark, 40)}}`,
    scheme: null,
  }
}

const STANDARD = '868px'

export const widePercentOf = (p: number): number =>
  Math.round(Math.min(100, Math.max(50, Number.isFinite(p) ? p : 80)) / 5) * 5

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

export function applyLook(s: Settings): void {
  if (typeof document === 'undefined') return
  const theme = themeCss(s.colorTheme)
  styleElement('aries-theme').textContent = theme.css
  window.aries?.setAppearance?.(theme.scheme ?? s.appearance)
  const root = document.documentElement
  root.style.setProperty('--spacing', s.compact ? 'calc(0.25rem * 0.82)' : '')
  if (!s.compact) root.style.removeProperty('--spacing')
  root.style.setProperty('--content-width', widthOf(s))
  root.dataset.compact = s.compact ? 'true' : 'false'
  const bubble = s.bubbleColor ? parseHex(s.bubbleColor) : null
  if (bubble === null) {
    root.style.removeProperty('--bubble')
    root.style.removeProperty('--bubble-fg')
    root.style.removeProperty('--bubble-edge')
    delete root.dataset.bubbleCustom
  } else {
    root.style.setProperty('--bubble', hexOf(bubble))
    root.style.setProperty('--bubble-edge', hexOf(bubble))
    root.style.setProperty('--bubble-fg', hexOf(luminance(bubble) > 0.45 ? 0x1f1e1d : 0xf5f4ee))
    root.dataset.bubbleCustom = 'true'
  }
  root.dataset.tableLines = s.tableLines
  styleElement('aries-tone').textContent = TONES[s.sidebarTone] ?? ''
  const vars: Record<string, string> = {
    '--link':
      s.linkColor === 'blue' ? 'var(--link-blue)' : s.linkColor === 'text' ? 'var(--foreground)' : 'var(--primary)',
    '--message-size': `${numberIn(s.messageSize, 13, 19, 15)}px`,
    '--message-leading': String(LEADINGS[s.lineHeight] ?? 1.6),
    '--para': String(PARAGRAPHS[s.paragraph] ?? 1),
    '--code-size': `${numberIn(s.codeSize, 11, 16, 13)}px`,
    '--read-font': s.readFont ? `"${s.readFont}", var(--font-sans)` : 'var(--font-sans)',
    '--bubble-radius': `${numberIn(s.bubbleRadius, 4, 24, 18)}px`,
    '--radius': `${numberIn(s.radius, 0, 16, 8)}px`,
    '--composer-radius': COMPOSER_RADII[s.composerShape] ?? '16px',
  }
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v)
  Object.assign(root.dataset, {
    linkColor: s.linkColor,
    bubbleStyle: s.bubbleStyle,
    bubbleSide: s.bubbleSide,
    tableZebra: String(s.tableZebra),
    timestamps: String(s.timestamps),
    motion: s.motion,
  })
  root.classList.toggle('vibrant', window.aries?.platform === 'darwin' && s.vibrancy)
}

const numberIn = (v: number, min: number, max: number, d: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d

const LEADINGS = { tight: 1.45, normal: 1.6, loose: 1.85 } as const
const PARAGRAPHS = { small: 0.6, normal: 1, large: 1.5 } as const
const COMPOSER_RADII = { round: '16px', soft: '10px', square: '4px' } as const

const TONES: Record<Settings['sidebarTone'], string> = {
  soft: '',
  same: ':root,html.vibrant{--sidebar:var(--background);--sidebar-accent:color-mix(in oklab, var(--foreground) 7%, var(--background));}',
  strong:
    ':root{--sidebar:color-mix(in oklab, var(--foreground) 8%, var(--background));--sidebar-accent:color-mix(in oklab, var(--foreground) 15%, var(--background));}' +
    'html.vibrant{--sidebar:color-mix(in oklab, color-mix(in oklab, var(--foreground) 12%, var(--background)) 70%, transparent);}',
}

export const appearanceFor = (s: Settings): Settings['appearance'] => themeCss(s.colorTheme).scheme ?? s.appearance

type Kind = { of: readonly string[] } | { min: number; max: number } | 'bool' | 'color' | 'font'
const SIMPLE = {
  appearance: { of: ['system', 'light', 'dark'] },
  bubbleColor: 'color',
  contentWidth: { of: ['standard', 'wide', 'full'] },
  contentWidthPercent: { min: 50, max: 100 },
  compact: 'bool',
  tableLines: { of: ['grid', 'rows'] },
  sidebarTone: { of: ['same', 'soft', 'strong'] },
  linkColor: { of: ['accent', 'blue', 'text'] },
  codeTheme: { of: ['github', 'dracula', 'solarized', 'nord'] },
  readFont: 'font',
  messageSize: { min: 13, max: 19 },
  codeSize: { min: 11, max: 16 },
  lineHeight: { of: ['tight', 'normal', 'loose'] },
  paragraph: { of: ['small', 'normal', 'large'] },
  bubbleStyle: { of: ['bubble', 'line', 'plain'] },
  bubbleSide: { of: ['right', 'left'] },
  bubbleRadius: { min: 4, max: 24 },
  tableZebra: 'bool',
  showDiskUsage: 'bool',
  usageSummary: 'bool',
  usageDisplayMode: { of: ['conversation', 'all'] },
  timestamps: 'bool',
  turnDuration: { of: ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'off'] },
  radius: { min: 0, max: 16 },
  composerShape: { of: ['round', 'soft', 'square'] },
  vibrancy: 'bool',
  motion: { of: ['on', 'reduced'] },
} as const satisfies Partial<Record<keyof Settings, Kind>>

type SimpleKey = keyof typeof SIMPLE
const SIMPLE_KEYS = Object.keys(SIMPLE) as SimpleKey[]

const FILE_SETTINGS = [
  ...SIMPLE_KEYS,
  'colorTheme',
  'fontFamily',
  'monoFontFamily',
  'fontSize',
] as const satisfies readonly (keyof Settings)[]

const DEFAULTS = Object.fromEntries(FILE_SETTINGS.map((k) => [k, defaultSettings[k]])) as Pick<
  Settings,
  (typeof FILE_SETTINGS)[number]
>
const defaults = (): Partial<Settings> => ({ ...DEFAULTS, colorTheme: { ...DEFAULTS.colorTheme } })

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

function read(kind: Kind, v: unknown): unknown {
  if (kind === 'bool') return typeof v === 'boolean' ? v : undefined
  if (kind === 'color') return color(v)
  if (kind === 'font') return typeof v === 'string' ? fontName(v) : undefined
  if ('of' in kind) return kind.of.includes(v as string) ? v : undefined
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(kind.max, Math.max(kind.min, v)) : undefined
}

export function fromFile(v: Record<string, unknown>, whole = false): Partial<Settings> {
  const out: Record<string, unknown> = whole ? defaults() : {}
  for (const k of SIMPLE_KEYS) {
    const x = read(SIMPLE[k], v[k])
    if (x !== undefined) out[k] = k === 'contentWidthPercent' ? widePercentOf(x as number) : x
  }
  const preset = presetKey(v.colorTheme)
  const accent = color(v.accentColor)
  const background = color(v.backgroundColor)
  if (preset !== undefined || accent !== undefined || background !== undefined || whole) {
    const now = whole ? DEFAULTS.colorTheme : useSettings.getState().colorTheme
    out.colorTheme = {
      preset: preset ?? now.preset,
      accent: accent !== undefined ? accent : now.accent,
      background: background !== undefined ? background : now.background,
    }
  }
  if (typeof v.fontFamily === 'string') out.fontFamily = fontName(v.fontFamily)
  if (typeof v.monoFontFamily === 'string') out.monoFontFamily = fontName(v.monoFontFamily)
  if (typeof v.fontSize === 'number' && Number.isFinite(v.fontSize)) out.fontSize = fontSizeOf(v.fontSize)
  return out as Partial<Settings>
}

export function toFile(s: Settings): Record<string, unknown> {
  const or = (k: keyof typeof DEFAULTS) => (s[k] === DEFAULTS[k] || s[k] === '' ? null : s[k])
  return {
    ...Object.fromEntries(SIMPLE_KEYS.map((k) => [k, or(k)])),
    colorTheme: s.colorTheme.preset || null,
    accentColor: s.colorTheme.accent,
    backgroundColor: s.colorTheme.background,
    fontFamily: or('fontFamily'),
    monoFontFamily: or('monoFontFamily'),
    fontSize: or('fontSize'),
  }
}

export const resetLook = (): void => updateSettings(defaults())

function changes(patch: Partial<Settings>): Partial<Settings> {
  const now = useSettings.getState() as unknown as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(patch).filter(([k, v]) => JSON.stringify(now[k]) !== JSON.stringify(v)),
  ) as Partial<Settings>
}

let fileRead = false

function startLook(): void {
  if (typeof window === 'undefined' || !window.aries) return
  setTimeout(() => applyLook(useSettings.getState()), 0)
  useSettings.subscribe((s, before) => {
    if (!FILE_SETTINGS.some((k) => s[k] !== before[k])) return
    queueMicrotask(() => applyLook(useSettings.getState()))
    if (fileRead) void window.aries.settings?.writeFile(toFile(s))
  })
  if (!isMainWindow) return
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
  window.aries.settings?.onFileChanged?.((v) => {
    const patch = changes(fromFile(v, true))
    if (Object.keys(patch).length) updateSettings(patch)
  })
}

startLook()
