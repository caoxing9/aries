export type AppIconId = 'horns' | 'ember' | 'synthwave' | 'slime' | 'jelly' | 'inky' | 'lotus' | 'ivory' | 'suspenders'

export interface AppIcon {
  id: AppIconId
  name: string
}

export const DEFAULT_APP_ICON: AppIconId = 'horns'

export const APP_ICONS: AppIcon[] = [
  { id: 'horns', name: 'Horns' },
  { id: 'synthwave', name: 'Synthwave' },
  { id: 'ember', name: 'Ember' },
  { id: 'slime', name: 'Slime' },
  { id: 'jelly', name: 'Jelly' },
  { id: 'inky', name: 'Inky' },
  { id: 'lotus', name: 'Fire Lotus' },
  { id: 'ivory', name: 'Ivory' },
  { id: 'suspenders', name: 'Suspenders' },
]

export const isAppIconId = (value: unknown): value is AppIconId => APP_ICONS.some((icon) => icon.id === value)

export const nativeIconName = (id: AppIconId): string | null =>
  id === DEFAULT_APP_ICON ? null : id[0].toUpperCase() + id.slice(1)

export const appIconOfNative = (name: string | null | undefined): AppIconId => {
  const id = name?.toLowerCase()
  return isAppIconId(id) ? id : DEFAULT_APP_ICON
}
