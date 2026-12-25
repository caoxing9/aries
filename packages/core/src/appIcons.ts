// The app icons one can pick (Settings › Appearance › App icon): the ram's
// horns, the app's own; the magic circle in several colours, or as slime; the
// pet as jelly, a lotus, or a pair of suspenders. They are drawn by
// `assets/app-icon/gen_icon.py` (its THEMES, the same ids) and built by its
// `build.sh` into the phone's alternate icons (`mobile/assets/icons`) and
// the Mac's Dock icons (`desktop/resources/app-icons`).

export type AppIconId = 'horns' | 'ember' | 'synthwave' | 'slime' | 'jelly' | 'inky' | 'lotus' | 'ivory' | 'suspenders'

export interface AppIcon {
  id: AppIconId
  /** Its name, English (the i18n key). */
  name: string
}

export const DEFAULT_APP_ICON: AppIconId = 'horns'

export const APP_ICONS: AppIcon[] = [
  // The ram's horns, white on black.
  { id: 'horns', name: 'Horns' },
  // The magic circle in neon: the app's own before the horns.
  { id: 'synthwave', name: 'Synthwave' },
  // The icon the app had first.
  { id: 'ember', name: 'Ember' },
  // The circle as goo, dripping.
  { id: 'slime', name: 'Slime' },
  { id: 'jelly', name: 'Jelly' },
  // The pet, as a dark glass jelly in the ember's light.
  { id: 'inky', name: 'Inky' },
  // A lotus seen from above: pearly, iridescent petals round a coral heart, the outermost ring glass.
  { id: 'lotus', name: 'Fire Lotus' },
  { id: 'ivory', name: 'Ivory' },
  // Suspenders seen from behind: a white Y on a black top, buttoned to a grey waist.
  { id: 'suspenders', name: 'Suspenders' },
]

export const isAppIconId = (value: unknown): value is AppIconId => APP_ICONS.some((icon) => icon.id === value)

/** The phone's alternate icon's name (expo-alternate-app-icons: PascalCase), `null` for the app's own. */
export const nativeIconName = (id: AppIconId): string | null =>
  id === DEFAULT_APP_ICON ? null : id[0].toUpperCase() + id.slice(1)

/** Which icon a native name (`nativeIconName`'s) is; the app's own for an unknown one. */
export const appIconOfNative = (name: string | null | undefined): AppIconId => {
  const id = name?.toLowerCase()
  return isAppIconId(id) ? id : DEFAULT_APP_ICON
}
