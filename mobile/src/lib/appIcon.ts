// The Home Screen icon: the app's own or one of its alternates (the magic
// circle in several colours, slime, the pet, the lotus, the suspenders; `app.config.ts`'s expo-alternate-app-icons). The
// system keeps the choice, so there is nothing of ours to save; `useAppIcon`
// holds it while the app runs, so the mark that waits (WorkingMark) is the icon's.

import { create } from 'zustand'
import { getAppIconName, setAlternateAppIcon, supportsAlternateIcons } from 'expo-alternate-app-icons'
import { type AppIconId, appIconOfNative, DEFAULT_APP_ICON, nativeIconName } from '@aries/core/appIcons'

export { APP_ICONS, type AppIconId } from '@aries/core/appIcons'

/** Settings' previews, small (`assets/app-icon/build.sh`). */
export const APP_ICON_THUMBS: Record<AppIconId, number> = {
  horns: require('../../assets/icons/thumbs/horns.png'),
  ember: require('../../assets/icons/thumbs/ember.png'),
  synthwave: require('../../assets/icons/thumbs/synthwave.png'),
  slime: require('../../assets/icons/thumbs/slime.png'),
  jelly: require('../../assets/icons/thumbs/jelly.png'),
  inky: require('../../assets/icons/thumbs/inky.png'),
  lotus: require('../../assets/icons/thumbs/lotus.png'),
  ivory: require('../../assets/icons/thumbs/ivory.png'),
  suspenders: require('../../assets/icons/thumbs/suspenders.png'),
}

export const canChangeAppIcon = (): boolean => supportsAlternateIcons

export function currentAppIcon(): AppIconId {
  try {
    return appIconOfNative(getAppIconName())
  } catch {
    return DEFAULT_APP_ICON
  }
}

/** The icon in use, as the app last set it. */
export const useAppIcon = create<{ id: AppIconId }>(() => ({ id: currentAppIcon() }))

/** Changes the icon; iOS says so in an alert of its own. */
export async function changeAppIcon(id: AppIconId): Promise<AppIconId> {
  const now = appIconOfNative(await setAlternateAppIcon(nativeIconName(id)))
  useAppIcon.setState({ id: now })
  return now
}
