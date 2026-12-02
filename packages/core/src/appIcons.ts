// The app icons one can pick (Settings › Appearance › App icon): the magic
// circle in other colours, as slime, or as the ram's sign. Ember is the app's own; the others are drawn by
// `assets/app-icon/gen_icon.py` (its THEMES, the same ids) and built by its
// `build.sh` into the phone's alternate icons (`mobile/assets/icons`) and
// the Mac's Dock icons (`desktop/resources/app-icons`).

export type AppIconId =
  | 'ember'
  | 'arcane'
  | 'glacier'
  | 'verdant'
  | 'aurum'
  | 'synthwave'
  | 'chrome'
  | 'slime'
  | 'jelly'
  | 'ram'
  | 'nightram'
  | 'ivory'

export interface AppIcon {
  id: AppIconId
  /** Its name, English (the i18n key). */
  name: string
}

export const DEFAULT_APP_ICON: AppIconId = 'ember'

export const APP_ICONS: AppIcon[] = [
  { id: 'ember', name: 'Ember' },
  { id: 'arcane', name: 'Arcane' },
  { id: 'glacier', name: 'Glacier' },
  { id: 'verdant', name: 'Verdant' },
  { id: 'aurum', name: 'Aurum' },
  { id: 'synthwave', name: 'Synthwave' },
  { id: 'chrome', name: 'Chrome' },
  // The circle as goo, dripping.
  { id: 'slime', name: 'Slime' },
  { id: 'jelly', name: 'Jelly' },
  // Aries's sign, the ram's horns, and its stars.
  { id: 'ram', name: 'Ram' },
  { id: 'nightram', name: 'Night Ram' },
  { id: 'ivory', name: 'Ivory' },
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
